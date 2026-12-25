// SPDX-License-Identifier: Apache-2.0
//
// write_file and edit_file inside the real loop: the real registry (schema and argument checks), the real
// workspace, the loop's approval flow with a person who answers LATE (the file changes while the question is
// open), and the texts the approval screen gets (escaped and capped by the loop, flags of the path in them).

import type { ChatBackend, ChatEvent, ChatRequest, ToolCall } from '@frapto/relay-client';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../limits.js';
import { runTurn } from '../loop.js';
import { createRedactor } from '../redact.js';
import type {
  AgentDeps,
  AgentEvent,
  AgentState,
  Approver,
  Decision,
  PermissionGate,
  PlannedCall,
} from '../types.js';
import { editFileTool } from './editFile.js';
import { ToolRegistry } from './registry.js';
import { makeBox, makeCtx, recordingCheckpoint, type Box } from './testbox.js';
import { writeFileTool } from './writeFile.js';

const call = (name: string, args: unknown, id: string): ToolCall => ({
  id,
  name,
  argsJson: JSON.stringify(args),
});

function backendOf(rounds: ToolCall[][]): ChatBackend & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let n = 0;
  return {
    requests,
    stream(req) {
      requests.push(structuredClone(req));
      const calls = rounds[n++] ?? [];
      return (async function* (): AsyncGenerator<ChatEvent> {
        if (calls.length > 0) {
          yield { type: 'done', finishReason: 'tool_calls', toolCalls: calls, partial: false };
        } else {
          yield { type: 'text', delta: 'done' };
          yield { type: 'done', finishReason: 'stop', toolCalls: [], partial: false };
        }
      })();
    },
  };
}

describe('write tools in the loop', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  async function play(
    rounds: ToolCall[][],
    o: {
      approver?: Approver;
      gate?: PermissionGate;
      log?: string[];
      signal?: AbortSignal;
    } = {},
  ) {
    const ctx = await makeCtx(box);
    const asks: PlannedCall[] = [];
    const gate: PermissionGate = o.gate ?? {
      decide: (p): Decision => {
        asks.push(p);
        return { kind: 'ask', reason: 'a write needs a decision', canRemember: false };
      },
      remember: () => undefined,
    };
    const deps: AgentDeps = {
      backend: backendOf(rounds),
      model: 'frapto/auto',
      tools: new ToolRegistry([writeFileTool, editFileTool]),
      gate,
      approver: o.approver ?? { request: () => Promise.resolve('approve') },
      limits: DEFAULT_LIMITS,
      redact: createRedactor([]),
      systemPrompt: 'SYSTEM',
      context: {
        workspace: ctx.workspace,
        cwd: box.proj,
        checkpoint: recordingCheckpoint(o.log ?? []),
        limits: DEFAULT_LIMITS,
        env: { passthrough: [] },
      },
    };
    const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
    const events: AgentEvent[] = [];
    const r = await runTurn(
      deps,
      state,
      'go',
      o.signal ?? new AbortController().signal,
      (e) => void events.push(e),
    );
    const results = state.history.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
    return { r, events, results, asks, state };
  }

  it('registers both tools and their schemas reject bad arguments before the tool runs', async () => {
    const reg = new ToolRegistry([writeFileTool, editFileTool]);
    expect(reg.validateArgs('write_file', { path: 'a' })).toMatch(/"content" is required/);
    expect(reg.validateArgs('edit_file', { path: 'a', old_string: 'x', new_string: 1 })).toMatch(
      /must be a string/,
    );
    expect(
      reg.validateArgs('edit_file', { path: 'a', old_string: 'x', new_string: 'y', zz: 1 }),
    ).toMatch(/unknown argument/);
    for (const s of reg.specs()) expect(s.description.length).toBeGreaterThan(200);
    const { results } = await play([[call('write_file', { path: 'a.txt' }, 'c1')]]);
    expect(results[0]).toMatch(/status=error/);
  });

  it('an approved write happens, and the approval screen got the diff, the real path and the flags', async () => {
    mkdirSync(join(box.proj, '.husky'));
    writeFileSync(join(box.proj, '.husky', 'pre-commit'), 'echo one\n');
    const { r, events, results, asks } = await play([
      [
        call(
          'edit_file',
          { path: '.husky/pre-commit', old_string: 'one', new_string: 'two' },
          'c1',
        ),
      ],
    ]);
    expect(r.stopReason).toBe('complete');
    expect(readFileSync(join(box.proj, '.husky', 'pre-commit'), 'utf8')).toBe('echo two\n');
    expect(results[0]).toMatch(/status=ok/);
    // what the gate saw: the verdict of the workspace for the real path, with the exec_config flag
    expect(asks).toHaveLength(1);
    const v = asks[0]?.verdicts[0];
    expect(v?.ok && v.flags).toContain('exec_config');
    const req = events.find((e) => e.type === 'approval_requested');
    expect(req?.type === 'approval_requested' && req.summary.diff).toContain('+echo two');
    expect(req?.type === 'approval_requested' && req.summary.summary).toContain('exec_config');
    expect(req?.type === 'approval_requested' && req.summary.paths[0]).toContain(
      '.husky/pre-commit',
    );
  });

  it('a rejected write changes nothing; a policy deny never reaches the person', async () => {
    writeFileSync(join(box.proj, 'a.txt'), 'keep\n');
    const rejected = await play([[call('write_file', { path: 'a.txt', content: 'new\n' }, 'c1')]], {
      approver: { request: () => Promise.resolve('reject') },
    });
    expect(readFileSync(join(box.proj, 'a.txt'), 'utf8')).toBe('keep\n');
    expect(rejected.results[0]).toMatch(/rejected/);
    let asked = 0;
    const denied = await play([[call('write_file', { path: 'a.txt', content: 'new\n' }, 'c1')]], {
      gate: {
        decide: () => ({ kind: 'deny', reason: 'no writes today' }),
        remember: () => undefined,
      },
      approver: {
        request: () => {
          asked++;
          return Promise.resolve('approve');
        },
      },
    });
    expect(asked).toBe(0);
    expect(readFileSync(join(box.proj, 'a.txt'), 'utf8')).toBe('keep\n');
    expect(denied.results[0]).toMatch(/Denied/);
  });

  it('the file changes while the person is deciding: nothing is written, and the model is told to read again', async () => {
    const f = join(box.proj, 'a.txt');
    writeFileSync(f, 'v1 target\n');
    const { results, events } = await play(
      [[call('edit_file', { path: 'a.txt', old_string: 'target', new_string: 'mine' }, 'c1')]],
      {
        approver: {
          request: () => {
            writeFileSync(f, 'v1 target\nsomeone added a line\n'); // the person is slow, an editor saves
            return Promise.resolve('approve');
          },
        },
      },
    );
    expect(readFileSync(f, 'utf8')).toBe('v1 target\nsomeone added a line\n');
    expect(results[0]).toMatch(/status=error/);
    expect(results[0]).toMatch(/changed after the preview/);
    expect(results[0]).toContain('read_file');
    const done = events.find((e) => e.type === 'tool_completed');
    expect(done?.type === 'tool_completed' && done.isError).toBe(true);
  });

  it('write_file: the same stale check, also for a file that did not exist', async () => {
    const f = join(box.proj, 'n.txt');
    const { results } = await play(
      [[call('write_file', { path: 'n.txt', content: 'mine\n' }, 'c1')]],
      {
        approver: {
          request: () => {
            writeFileSync(f, 'theirs\n');
            return Promise.resolve('approve');
          },
        },
      },
    );
    expect(readFileSync(f, 'utf8')).toBe('theirs\n');
    expect(results[0]).toMatch(/changed after the preview/);
  });

  it('an edit whose old_string is not there is reported to the model without asking the person', async () => {
    writeFileSync(join(box.proj, 'a.txt'), 'x\n');
    let asked = 0;
    const { results } = await play(
      [[call('edit_file', { path: 'a.txt', old_string: 'nope', new_string: 'y' }, 'c1')]],
      {
        approver: {
          request: () => {
            asked++;
            return Promise.resolve('approve');
          },
        },
      },
    );
    expect(asked).toBe(0);
    expect(results[0]).toMatch(/status=error/);
    expect(results[0]).toMatch(/not found/);
  });

  it('a protected path is refused before anyone is asked', async () => {
    mkdirSync(join(box.home, '.ssh'), { recursive: true });
    let asked = 0;
    const { results } = await play(
      [
        [
          call(
            'write_file',
            { path: join(box.home, '.ssh', 'authorized_keys'), content: 'ssh-rsa AAA' },
            'c1',
          ),
        ],
      ],
      {
        approver: {
          request: () => {
            asked++;
            return Promise.resolve('approve');
          },
        },
      },
    );
    expect(asked).toBe(0);
    expect(results[0]).toMatch(/protected/);
  });

  it('hidden characters in a diff are shown escaped by the loop and counted as hazards', async () => {
    const { events } = await play(
      [[call('write_file', { path: 'b.txt', content: 'safe \u202e evil\n' }, 'c1')]],
      { approver: { request: () => Promise.resolve('reject') } },
    );
    const req = events.find((e) => e.type === 'approval_requested');
    expect(req?.type === 'approval_requested' && req.summary.diff).toContain('\\u202e');
    expect(req?.type === 'approval_requested' && req.summary.diff).not.toContain('\u202e');
    expect(req?.type === 'approval_requested' && req.hazards).toBeGreaterThan(0);
  });

  it('an abort while the person is deciding writes nothing and leaves no directories or temp files', async () => {
    const ac = new AbortController();
    const { r } = await play([[call('write_file', { path: 'd1/d2/f.txt', content: 'x' }, 'c1')]], {
      signal: ac.signal,
      approver: {
        request: () => {
          ac.abort();
          return new Promise(() => undefined);
        },
      },
    });
    expect(r.stopReason).toBe('aborted');
    expect(readdirSync(box.proj).filter((n) => n.startsWith('d1') || n.endsWith('.tmp'))).toEqual(
      [],
    );
  });

  it('the checkpoint hook sees the real path and the created directories, in order', async () => {
    const log: string[] = [];
    await play([[call('write_file', { path: 'k/f.txt', content: 'x' }, 'c1')]], { log });
    expect(log).toEqual([
      `before:${join(box.proj, 'k', 'f.txt')}`,
      `dir:${join(box.proj, 'k')}`,
      `after:${join(box.proj, 'k', 'f.txt')}`,
    ]);
  });

  it('C1 in the loop: a right and a wrong guess about a .env file look the same to the model', async () => {
    writeFileSync(join(box.proj, '.env'), 'DB=1\nAPI_KEY=hunter2secret\nX=2\n');
    const rejecting: Approver = { request: () => Promise.resolve('reject') };
    const { results, asks, events } = await play(
      [
        [
          call(
            'edit_file',
            { path: '.env', old_string: 'API_KEY=hunter2s', new_string: 'q' },
            'c1',
          ),
          call(
            'edit_file',
            { path: '.env', old_string: 'API_KEY=hunter2x', new_string: 'q' },
            'c2',
          ),
          call(
            'edit_file',
            { path: '.env', old_string: 'API_KEY=hunter2x\nZZZ', new_string: 'q' },
            'c3',
          ),
        ],
      ],
      { approver: rejecting },
    );
    // all three went to the person (a gate that always asks): none was turned away on its content
    expect(asks).toHaveLength(3);
    const norm = (r: string | undefined): string =>
      (r ?? '').replace(/boundary=[0-9a-f]+/g, 'boundary=B').replace(/c[123]/g, 'cN');
    expect(norm(results[0])).toBe(norm(results[1]));
    expect(norm(results[1])).toBe(norm(results[2]));
    expect(results[0]).toMatch(/rejected/);
    expect(results.join('\n')).not.toMatch(/not found|first line|matches/);
    const done = events.find((e) => e.type === 'turn_completed');
    expect(done?.type === 'turn_completed' && done.deniedCount).toBe(3); // the person's rejections
  });

  it('M5: an edit that does not match is an ordinary error result, not a denial', async () => {
    writeFileSync(join(box.proj, 'a.txt'), 'hello\n');
    const { events, results } = await play([
      [call('edit_file', { path: 'a.txt', old_string: 'nope', new_string: 'x' }, 'c1')],
    ]);
    expect(results[0]).toMatch(/not found/);
    const done = events.find((e) => e.type === 'turn_completed');
    expect(done?.type === 'turn_completed' && done.deniedCount).toBe(0);
  });

  it('I1 in the loop: the flag for an incomplete preview reaches the gate and the approval screen', async () => {
    writeFileSync(
      join(box.proj, 'm.txt'),
      Array.from({ length: 400 }, (_, i) => (i % 5 === 0 ? 'HIT' : `l${i}`)).join('\n') + '\n',
    );
    const { asks, events } = await play([
      [
        call(
          'edit_file',
          { path: 'm.txt', old_string: 'HIT', new_string: 'evil', replace_all: true },
          'c1',
        ),
      ],
    ]);
    expect(asks[0]?.summary.previewIncomplete).toBe(true);
    const req = events.find((e) => e.type === 'approval_requested');
    expect(req?.type === 'approval_requested' && req.summary.previewIncomplete).toBe(true);
    const proposed = events.find((e) => e.type === 'tool_proposed');
    expect(proposed?.type === 'tool_proposed' && proposed.summary.previewIncomplete).toBe(true);
  });
});
