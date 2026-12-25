// SPDX-License-Identifier: Apache-2.0
//
// The engine inside the real loop with the real tools and a real workspace: what the model asks for, what the
// gate decides, what the person is asked, and what happens on disk. The headless case (`-p`: a person is never
// available, so every ask is answered "reject") is the one that matters most here.
//
// No test here lets a destructive command run if the gate were wrong: the commands that must be refused or asked
// are harmless ones (`touch`, `cat` of a missing file, a `git push` in a directory that is no repository); the
// built-in deny list itself is tested on text only (destructive.test.ts, engine.test.ts).

import type { ChatBackend, ChatEvent, ToolCall } from '@frapto/relay-client';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../limits.js';
import { runTurn } from '../loop.js';
import { createRedactor } from '../redact.js';
import { editFileTool } from '../tools/editFile.js';
import { readFileTool } from '../tools/readFile.js';
import { ToolRegistry } from '../tools/registry.js';
import { runCommandTool } from '../tools/runCommand.js';
import { makeBox, makeCtx, recordingCheckpoint, type Box } from '../tools/testbox.js';
import { writeFileTool } from '../tools/writeFile.js';
import type { AgentDeps, AgentEvent, AgentState, ApprovalDecision, Approver } from '../types.js';
import { PermissionEngine, type ApprovalMode, type AuditEntry } from './engine.js';
import { emptyRules, parseRules, type RuleSet } from './rules.js';

const linux = process.platform === 'linux';
const call = (name: string, args: unknown, id: string): ToolCall => ({
  id,
  name,
  argsJson: JSON.stringify(args),
});

function backendOf(rounds: ToolCall[][]): ChatBackend {
  let n = 0;
  return {
    stream() {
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

/** What `-p` does: nobody is there, every question is answered "reject". */
const denyAll: Approver = { request: () => Promise.resolve('reject') };

let box: Box;
beforeEach(() => {
  box = makeBox();
});
afterEach(() => box.cleanup());

async function play(
  rounds: ToolCall[][],
  o: {
    mode: ApprovalMode;
    approver?: Approver;
    user?: RuleSet;
    project?: RuleSet;
    audit?: (e: AuditEntry) => void;
    tainted?: boolean;
  },
) {
  const ctx = await makeCtx(box);
  const engine = new PermissionEngine({
    mode: o.mode,
    user: o.user ?? emptyRules(),
    project: o.project ?? emptyRules(),
    root: ctx.workspace.root,
    ...(o.audit !== undefined ? { audit: o.audit } : {}),
  });
  const asked: { tool: string; reason: string; canRemember: boolean }[] = [];
  const inner = o.approver ?? denyAll;
  const approver: Approver = {
    request: (req, signal) => {
      asked.push({ tool: req.tool, reason: req.reason, canRemember: req.canRemember });
      return inner.request(req, signal);
    },
  };
  const deps: AgentDeps = {
    backend: backendOf(rounds),
    model: 'frapto/auto',
    tools: new ToolRegistry([readFileTool, writeFileTool, editFileTool, runCommandTool]),
    gate: engine,
    approver,
    limits: DEFAULT_LIMITS,
    redact: createRedactor([]),
    systemPrompt: 'SYSTEM',
    context: {
      workspace: ctx.workspace,
      cwd: box.proj,
      checkpoint: recordingCheckpoint([]),
      limits: DEFAULT_LIMITS,
      env: { passthrough: [] },
    },
  };
  const state: AgentState = {
    history: [],
    turn: 0,
    totalTokens: 0,
    tainted: o.tainted ?? false,
  };
  const events: AgentEvent[] = [];
  const r = await runTurn(
    deps,
    state,
    'go',
    new AbortController().signal,
    (e) => void events.push(e),
  );
  const results = state.history.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
  return { r, events, results, asked, engine };
}

const allowRules = (tool: string, ...m: string[]): RuleSet =>
  parseRules(`[[allow]]\ntool = "${tool}"\nmatch = ${JSON.stringify(m)}\n`, 'user').rules;

describe('headless: every ask is answered "reject"', () => {
  it('full-auto: files that make something run later are asked, and nothing is written', async () => {
    mkdirSync(join(box.proj, '.husky'));
    mkdirSync(join(box.proj, '.git'));
    mkdirSync(join(box.proj, '.frapto'));
    const targets = [
      ['.husky/pre-commit', 'echo x\n'],
      ['.git/hooks-x', 'x\n'],
      ['.env', 'TOKEN=1\n'],
      ['.npmrc', 'ignore-scripts=false\n'],
      ['.frapto/permissions.toml', '[[allow]]\ntool = "run_command"\nmatch = ["*"]\n'],
      ['.github/workflows/ci.yml', 'on: push\n'],
    ] as const;
    const { asked, results } = await play(
      targets.map(([path, content], i) => [call('write_file', { path, content }, `c${i}`)]),
      { mode: 'full-auto' },
    );
    expect(asked.map((a) => a.tool)).toEqual(targets.map(() => 'write_file'));
    for (const a of asked) expect(a.canRemember).toBe(false);
    expect(results.every((x) => /reject|Denied/i.test(x))).toBe(true);
    for (const [path] of targets) expect(existsSync(join(box.proj, path)), path).toBe(false);
  });

  it('full-auto: a risky command, a command naming a credential file and a write outside the workspace are asked', async () => {
    const { asked, results } = await play(
      [
        [call('run_command', { command: 'git push origin main' }, 'c1')],
        [call('run_command', { command: 'cat relay.json' }, 'c2')],
        [call('write_file', { path: join(box.outside, 'x.txt'), content: 'x\n' }, 'c3')],
      ],
      { mode: 'full-auto' },
    );
    expect(asked).toHaveLength(3);
    expect(asked.every((a) => a.canRemember === false)).toBe(true);
    expect(results.every((x) => /reject|Denied/i.test(x))).toBe(true);
    expect(existsSync(join(box.outside, 'x.txt'))).toBe(false);
  });

  it.skipIf(!linux)(
    'a command a deny rule refuses never reaches the person and never runs',
    async () => {
      const marker = join(box.proj, 'ran');
      const { asked, results } = await play(
        [[call('run_command', { command: `echo go && touch ${marker}` }, 'c1')]],
        {
          mode: 'full-auto',
          approver: { request: () => Promise.resolve('approve') },
          user: parseRules('[[deny]]\ntool = "run_command"\nmatch = ["touch *"]\n', 'user').rules,
        },
      );
      expect(asked).toHaveLength(0);
      expect(results[0]).toMatch(/Denied/);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('a protected path is denied (not asked) in every mode', async () => {
    for (const mode of ['suggest', 'auto-edit', 'full-auto'] as const) {
      const { asked, results } = await play(
        [[call('read_file', { path: join(box.fh, 'run', 'relay.json') }, 'c1')]],
        { mode, approver: { request: () => Promise.resolve('approve') } },
      );
      expect(asked, mode).toHaveLength(0);
      expect(results[0], mode).toMatch(/Denied|protected/i);
    }
  });

  it('a write whose preview does not show everything is asked, in auto-edit and full-auto', async () => {
    const big = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n') + '\n';
    for (const mode of ['auto-edit', 'full-auto'] as const) {
      const { asked } = await play(
        [[call('write_file', { path: `big-${mode}.txt`, content: big }, 'c1')]],
        { mode },
      );
      expect(asked, mode).toHaveLength(1);
      expect(asked[0]?.canRemember).toBe(false);
      expect(existsSync(join(box.proj, `big-${mode}.txt`))).toBe(false);
    }
  });
});

describe('what the modes do with ordinary calls', () => {
  it('auto-edit writes an ordinary file without asking; suggest asks', async () => {
    const a = await play([[call('write_file', { path: 'a.txt', content: 'one\n' }, 'c1')]], {
      mode: 'auto-edit',
    });
    expect(a.asked).toHaveLength(0);
    expect(readFileSync(join(box.proj, 'a.txt'), 'utf8')).toBe('one\n');
    const s = await play([[call('write_file', { path: 'b.txt', content: 'one\n' }, 'c1')]], {
      mode: 'suggest',
    });
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]?.reason).toMatch(/^mode: suggest/);
    expect(existsSync(join(box.proj, 'b.txt'))).toBe(false);
  });

  it('reads never ask, also in suggest', async () => {
    writeFileSync(join(box.proj, 'r.txt'), 'hello\n');
    const { asked, results } = await play([[call('read_file', { path: 'r.txt' }, 'c1')]], {
      mode: 'suggest',
    });
    expect(asked).toHaveLength(0);
    expect(results[0]).toContain('hello');
  });

  it('a tainted session asks even in full-auto, and reads stay free', async () => {
    writeFileSync(join(box.proj, 'r.txt'), 'hello\n');
    const { asked } = await play(
      [
        [call('read_file', { path: 'r.txt' }, 'c1')],
        [call('write_file', { path: 'w.txt', content: 'x\n' }, 'c2')],
      ],
      { mode: 'full-auto', tainted: true },
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.reason).toMatch(/^taint:/);
  });

  it('an allow rule lets a write through in suggest mode; a deny rule refuses one in full-auto', async () => {
    const allowed = await play(
      [[call('write_file', { path: 'docs/a.md', content: 'x\n' }, 'c1')]],
      { mode: 'suggest', user: allowRules('write_file', 'docs/**') },
    );
    expect(allowed.asked).toHaveLength(0);
    expect(readFileSync(join(box.proj, 'docs', 'a.md'), 'utf8')).toBe('x\n');
    const denied = await play(
      [[call('write_file', { path: 'secrets/k.txt', content: 'x\n' }, 'c1')]],
      {
        mode: 'full-auto',
        user: parseRules('[[deny]]\ntool = "write_file"\nmatch = ["secrets/**"]\n', 'user').rules,
      },
    );
    expect(denied.asked).toHaveLength(0);
    expect(existsSync(join(box.proj, 'secrets', 'k.txt'))).toBe(false);
  });
});

describe('"always allow": exact, session-only, and only when the engine said it could', () => {
  it.skipIf(!linux)(
    'approve_always on a command lets the same command run again, and only it',
    async () => {
      const approvals: ApprovalDecision[] = ['approve_always'];
      const approver: Approver = { request: () => Promise.resolve(approvals.shift() ?? 'reject') };
      const { asked, results } = await play(
        [
          [call('run_command', { command: 'echo one' }, 'c1')],
          [call('run_command', { command: 'echo one' }, 'c2')],
          [call('run_command', { command: 'echo two' }, 'c3')],
        ],
        { mode: 'suggest', approver },
      );
      // asked for the first and the third; the second was remembered
      expect(asked.map((a) => a.canRemember)).toEqual([true, true]);
      expect(results[0]).toContain('one');
      expect(results[1]).toContain('one');
      expect(results[2]).toMatch(/reject/i);
    },
  );

  it('approve_always on a call that cannot be remembered is taken as a single approval', async () => {
    mkdirSync(join(box.proj, '.husky'));
    const { asked } = await play(
      [
        [call('write_file', { path: '.husky/a', content: 'x\n' }, 'c1')],
        [call('write_file', { path: '.husky/a', content: 'y\n' }, 'c2')],
      ],
      { mode: 'full-auto', approver: { request: () => Promise.resolve('approve_always') } },
    );
    expect(asked).toHaveLength(2);
    expect(readFileSync(join(box.proj, '.husky', 'a'), 'utf8')).toBe('y\n');
  });
});

describe('audit through the loop', () => {
  it('has one entry per decision and no content', async () => {
    const seen: AuditEntry[] = [];
    await play(
      [[call('write_file', { path: 'TOPSECRET-name.txt', content: 'TOPSECRET-body\n' }, 'c1')]],
      { mode: 'suggest', audit: (e) => seen.push(e) },
    );
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain('TOPSECRET');
  });
});
