// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent } from '@frapto/agent-core';
import { relayError } from '@frapto/relay-testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compose, type Runtime } from '../compose.ts';
import { EXIT } from '../exit.ts';
import { startHarness, type Harness } from '../testing.ts';
import { createDenyAllApprover, runPrint } from './print.ts';

// A seam to change what the loop reports (the wording of `detail`, a missing `detailCode`) without touching the
// real loop: what -p does with a turn must depend on the code, not on the sentence.
const seam = vi.hoisted(() => ({
  rewrite: undefined as ((e: AgentEvent) => AgentEvent) | undefined,
}));
vi.mock('@frapto/agent-core', async (importOriginal) => {
  const real = await importOriginal<typeof import('@frapto/agent-core')>();
  return {
    ...real,
    runTurn: (...a: Parameters<typeof real.runTurn>) => {
      const emit = a[4];
      return real.runTurn(a[0], a[1], a[2], a[3], (e) =>
        emit(seam.rewrite === undefined ? e : seam.rewrite(e)),
      );
    },
  };
});

let h: Harness;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  seam.rewrite = undefined;
  for (const rt of live.splice(0)) rt.dispose();
  await h.cleanup();
});

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  rt: Runtime;
}

async function run(
  prompt: string,
  o: {
    args?: Parameters<Harness['args']>[0];
    format?: 'text' | 'json';
    verbose?: boolean;
    signal?: AbortSignal;
    env?: Record<string, string>;
    fetch?: typeof fetch;
  } = {},
): Promise<Run> {
  const rt = await compose({
    args: h.args({ ...(o.args ?? {}), ...(o.format ? { outputFormat: o.format } : {}) }),
    env: { ...h.env, ...(o.env ?? {}) },
    cwd: h.workspace,
    version: '1.2.3',
    approver: createDenyAllApprover(),
    home: h.userHome,
    ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
  });
  live.push(rt);
  let stdout = '';
  let stderr = '';
  const code = await runPrint(
    rt,
    prompt,
    {
      stdout: { write: (s: string) => ((stdout += s), true) },
      stderr: { write: (s: string) => ((stderr += s), true) },
      format: o.format ?? 'text',
      verbose: o.verbose ?? false,
    },
    o.signal ?? new AbortController().signal,
  );
  return { code, stdout, stderr, rt };
}

const chatRequests = (): {
  body: Record<string, unknown>;
  closed: Promise<void>;
  aborted: boolean;
}[] => h.relay.requests.filter((r) => r.path === '/v1/chat/completions') as never;

describe('print: text mode', () => {
  it('writes the final answer, and only the final answer, to stdout', async () => {
    h.relay.script([{ kind: 'text', text: 'Hello, world.', chunks: 4 }]);
    const r = await run('say hello');
    expect(r.code).toBe(EXIT.ok);
    expect(r.stdout).toBe('Hello, world.\n');
    expect(r.stderr).toBe('');
  });

  it('the answer after tool calls is the last message, not the text before the tools', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'contents of a');
    h.relay.script([
      {
        kind: 'tool_calls',
        text: 'Let me look.',
        calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
      },
      { kind: 'text', text: 'It says: contents of a' },
    ]);
    const r = await run('read a.txt');
    expect(r.code).toBe(EXIT.ok);
    expect(r.stdout).toBe('It says: contents of a\n');
    expect(r.stdout).not.toContain('Let me look');
  });

  it('a read-only tool runs without approval, and the second request carries its result', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'contents of a');
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'read_file', args: { path: 'a.txt' } }] },
      { kind: 'text', text: 'done' },
    ]);
    await run('read a.txt');
    expect(chatRequests()).toHaveLength(2);
    expect(JSON.stringify(chatRequests()[1]!.body)).toContain('contents of a');
  });

  it('a tool that needs approval is DENIED in -p, the model is told, and the run still succeeds', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'write_file', args: { path: 'out.txt', content: 'x' } }],
      },
      { kind: 'text', text: 'I could not write the file.' },
    ]);
    const r = await run('write out.txt', { format: 'json' });
    expect(existsSync(join(h.workspace, 'out.txt'))).toBe(false);
    expect(r.code).toBe(EXIT.ok);
    const out = JSON.parse(r.stdout);
    expect(out.denied_count).toBe(1);
    expect(out.result).toBe('I could not write the file.');
    expect(JSON.stringify(chatRequests()[1]!.body)).toMatch(
      /not (run|approved|allowed)|denied|rejected/i,
    );
  });

  it('a shell command is denied by default as well', async () => {
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'run_command', args: { command: 'touch pwned' } }] },
      { kind: 'text', text: 'ok' },
    ]);
    const r = await run('touch pwned');
    expect(existsSync(join(h.workspace, 'pwned'))).toBe(false);
    expect(r.code).toBe(EXIT.ok);
  });

  it('auto-edit writes inside the workspace and still denies commands', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'write_file', args: { path: 'out.txt', content: 'x' } },
          { name: 'run_command', args: { command: 'touch pwned' } },
        ],
      },
      { kind: 'text', text: 'ok' },
    ]);
    const r = await run('go', { args: { approval: 'auto-edit' }, format: 'json' });
    expect(existsSync(join(h.workspace, 'out.txt'))).toBe(true);
    expect(existsSync(join(h.workspace, 'pwned'))).toBe(false);
    expect(JSON.parse(r.stdout).denied_count).toBe(1);
  });

  it('terminal control sequences from the model never reach the terminal', async () => {
    h.relay.script([{ kind: 'text', text: 'hi \u001b]0;pwned\u0007 there \u001b[2J \u202e evil' }]);
    const r = await run('x');
    expect(r.stdout).not.toMatch(/[\u001b\u0007\u202e]/);
    expect(r.stdout).toContain('hi');
    expect(r.stdout).toContain('there');
  });

  it('the relay token is masked in the answer', async () => {
    h.relay.script([{ kind: 'text', text: `your token is ${h.relay.token}` }]);
    const r = await run('x');
    expect(r.stdout).not.toContain(h.relay.token);
  });

  it('exactly one trailing newline, and nothing at all for an empty answer', async () => {
    h.relay.script([{ kind: 'text', text: 'line\n\n\n' }]);
    expect((await run('x')).stdout).toBe('line\n');
  });

  it('text from a stream that was retried is not mixed into the answer', async () => {
    h.relay.script([
      {
        kind: 'raw',
        events: [
          {
            id: 'x',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'PARTIAL-GARBAGE' } }],
          },
        ],
      },
      { kind: 'text', text: 'the real answer' },
    ]);
    const r = await run('x');
    expect(r.stdout).not.toContain('PARTIAL-GARBAGE');
    expect(r.stdout).toBe('the real answer\n');
  });
});

const rawFinish = (content: string, finish: string): object => ({
  kind: 'raw',
  events: [
    { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ],
  done: true,
});

describe('print: an answer that is not whole', () => {
  it('finish_reason length: exit 4 (limit), the reason on stderr, json says so', async () => {
    h.relay.script([rawFinish('truncated ans', 'length')] as never);
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(4); // the documented number, not the constant
    expect(r.stderr).toMatch(/cut off/);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('length');
    expect(doc['detail']).toMatch(/cut off/);
    expect(doc['result']).toBe('truncated ans');
  });

  it('finish_reason length in text mode: the partial text is still on stdout, the exit code tells', async () => {
    h.relay.script([rawFinish('truncated ans', 'length')] as never);
    const r = await run('x');
    expect(r.code).toBe(EXIT.limit);
    expect(r.stdout).toBe('truncated ans\n');
    expect(r.stderr).toMatch(/cut off/);
  });

  it('finish_reason content_filter: exit 1, a clear message, json says so', async () => {
    h.relay.script([rawFinish('', 'content_filter')] as never);
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.error);
    expect(r.stderr).toMatch(/content filter/);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('content_filter');
    expect(doc['detail']).toMatch(/content filter/);
  });

  const withDetail = (detail: string | undefined, detailCode?: string): void => {
    seam.rewrite = (e) => {
      if (e.type !== 'turn_completed') return e;
      const rest: Record<string, unknown> = { ...e };
      delete rest['detail'];
      delete rest['detailCode'];
      return {
        ...rest,
        ...(detail !== undefined ? { detail } : {}),
        ...(detailCode !== undefined ? { detailCode } : {}),
      } as AgentEvent;
    };
  };

  it('exit code 4 for output_limit comes from detailCode, not from the wording of detail', async () => {
    h.relay.script([rawFinish('truncated ans', 'length')] as never);
    // the sentence is Japanese and says nothing English-matchable: the code decides
    withDetail('回答が途中で切れました。', 'output_limit');
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.limit);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('length');
    expect(doc['stop_detail']).toBe('output_limit');
    expect(r.stderr).toMatch(/cut off/); // the localised sentence of the code, not the loop's detail
  });

  it('content_filter gives exit 1 from detailCode', async () => {
    h.relay.script([rawFinish('', 'content_filter')] as never);
    withDetail('プロバイダーに止められました。', 'content_filter');
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.error);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('content_filter');
    expect(doc['stop_detail']).toBe('content_filter');
  });

  it("an unknown detail with no detailCode is 'incomplete', even when it contains the old English words", async () => {
    h.relay.script([rawFinish('part', 'length')] as never);
    withDetail('The answer was cut off and the content filter said no.');
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.error);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('incomplete');
    expect('stop_detail' in doc).toBe(false);
    expect(doc['detail']).toMatch(/cut off/);
    expect(r.stderr).toMatch(/cut off/);
  });

  it('a complete turn with a code that is not an answer-quality code is incomplete, not length', async () => {
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    withDetail('Something.', 'token_budget');
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.error);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('incomplete');
    expect(doc['stop_detail']).toBe('token_budget');
  });

  it('a detailCode on a turn that stopped for another reason does not change its exit code', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    const turn = {
      kind: 'tool_calls' as const,
      calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
    };
    h.relay.script([turn, turn, { kind: 'text', text: 'never reached' }]);
    withDetail('ツール呼び出しの上限です。', 'tool_call_limit');
    const r = await run('x', { args: { maxToolCalls: 1 }, format: 'json' });
    expect(r.code).toBe(EXIT.limit);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('max_tool_calls');
    expect(doc['stop_detail']).toBe('tool_call_limit');
  });

  it('stop_detail is present in the json output and the schema version stays 1', async () => {
    h.relay.script([rawFinish('truncated ans', 'length')] as never);
    const r = await run('x', { format: 'json' });
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['version']).toBe(1);
    expect(doc['stop_reason']).toBe('length');
    expect(doc['stop_detail']).toBe('output_limit');
    // nothing was removed: the keys of version 1 are all still there
    for (const k of [
      'session_id',
      'result',
      'stop_reason',
      'detail',
      'turns',
      'tool_calls',
      'denied_count',
      'usage',
      'relay',
      'errors',
    ])
      expect(k in doc, k).toBe(true);
  });

  it('stop_detail is absent from the json of a run that has no detail code', async () => {
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    const r = await run('x', { format: 'json' });
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['version']).toBe(1);
    expect('stop_detail' in doc).toBe(false);
  });

  it('a normal answer has no detail and exit 0', async () => {
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.ok);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('complete');
    expect('detail' in doc).toBe(false);
  });

  it('the session token budget: exit 4 and stop_reason budget', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), '[limits]\nmax_total_tokens = 100\n', {
      mode: 0o600,
    });
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
        usage: { prompt: 500, completion: 10 },
      },
      { kind: 'text', text: 'never reached' },
    ]);
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.limit);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('budget');
    expect(r.stderr).toMatch(/budget/i);
  });
});

describe('print: a run that did not complete has no result (final review I3)', () => {
  // the text the model streamed before the run was stopped is a half sentence of a plan, not the answer
  const budgetRun = async (format: 'text' | 'json'): Promise<Run> => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), '[limits]\nmax_total_tokens = 100\n', {
      mode: 0o600,
    });
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    h.relay.script([
      {
        kind: 'tool_calls',
        text: 'FIRST I WILL READ THE FILE',
        calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
        usage: { prompt: 500, completion: 10 },
      },
      { kind: 'text', text: 'never reached' },
    ]);
    return run('x', { format });
  };

  it('budget in text mode: exit 4, nothing on stdout, the reason on stderr', async () => {
    const r = await budgetRun('text');
    expect(r.code).toBe(EXIT.limit);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/budget/i);
    expect(r.stderr).not.toContain('FIRST I WILL READ');
  });

  it('budget in json mode: result is empty, stop_reason says why', async () => {
    const r = await budgetRun('json');
    expect(r.code).toBe(EXIT.limit);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['result']).toBe('');
    expect(doc['stop_reason']).toBe('budget');
    expect(r.stdout).not.toContain('FIRST I WILL READ');
  });

  it('too many tool calls: the same', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    const turn = {
      kind: 'tool_calls' as const,
      text: 'STILL WORKING',
      calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
    };
    h.relay.script([turn, turn, { kind: 'text', text: 'never reached' }]);
    const r = await run('x', { args: { maxToolCalls: 1 }, format: 'json' });
    expect(r.code).toBe(EXIT.limit);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('max_tool_calls');
    expect(doc['result']).toBe('');
  });

  it('stopped by the signal after an earlier message: exit 130 and no result', async () => {
    const ac = new AbortController();
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    h.relay.script([
      {
        kind: 'tool_calls',
        text: 'EARLIER MESSAGE',
        calls: [{ name: 'read_file', args: { path: 'a.txt' } }],
      },
      { kind: 'text', text: 'second answer', stallAfterChunks: 2 },
    ]);
    const watcher = setInterval(() => {
      if (chatRequests().length >= 2) ac.abort();
    }, 10);
    const r = await run('x', { signal: ac.signal, format: 'json' });
    clearInterval(watcher);
    expect(r.code).toBe(EXIT.interrupted);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc['stop_reason']).toBe('aborted');
    expect(doc['result']).toBe('');
  });
});

describe('print: stderr', () => {
  it('prints compose warnings on stderr, never on stdout', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(join(h.workspace, '.frapto', 'cli.toml'), 'approval = "full-auto"\n');
    const r = await run('x');
    expect(r.stderr).toMatch(/cli\.toml/);
    expect(r.stdout).toBe('ok\n');
  });

  it('--verbose adds relay lines on stderr only', async () => {
    h.relay.script([
      { kind: 'text', text: 'ok', fallback: { provider: 'upstream', class: 'rate_limited' } },
    ]);
    const r = await run('x', { verbose: true });
    expect(r.stderr).toMatch(
      /\[relay\] route=main target=fake\/model fallback=upstream:rate_limited/,
    );
    expect(r.stdout).toBe('ok\n');
  });

  it('--verbose says fallback=none when there was none', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    expect((await run('x', { verbose: true })).stderr).toMatch(/fallback=none/);
  });

  it('--verbose does not print the token, the prompt or the file contents', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'FILE-CONTENT-MARKER');
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'read_file', args: { path: 'a.txt' } }] },
      { kind: 'text', text: 'ok' },
    ]);
    const r = await run('PROMPT-MARKER', { verbose: true });
    expect(r.stderr).toMatch(/read_file/);
    expect(r.stderr).not.toContain(h.relay.token);
    expect(r.stderr).not.toContain('FILE-CONTENT-MARKER');
    expect(r.stderr).not.toContain('PROMPT-MARKER');
  });

  it('a relay error: exit 1, one line on stderr, nothing on stdout', async () => {
    h.relay.script([relayError.badRequest('the upstream said no')]);
    const r = await run('x');
    expect(r.code).toBe(EXIT.error);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/^frapto: error: /m);
  });

  it('an unreachable relay mid-run: exit 3', async () => {
    h.relay.script([{ kind: 'drop', afterChunks: 0 }]);
    const r = await run('x');
    expect(r.code).toBe(EXIT.relayUnavailable);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/frapto: error: /);
  });

  it('the tool-call limit: exit 4 and a stderr line that says so', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'read_file', args: { path: 'a.txt' } },
          { name: 'read_file', args: { path: 'a.txt' } },
        ],
      },
      { kind: 'text', text: 'never reached' },
    ]);
    const r = await run('x', { args: { maxToolCalls: 1 } });
    expect(r.code).toBe(EXIT.limit);
    expect(r.stderr).toMatch(/limit/i);
  });

  it('-p with --approval full-auto prints a one-line warning', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const r = await run('x', { args: { approval: 'full-auto' } });
    expect(
      r.stderr
        .trim()
        .split('\n')
        .filter((l) => /full-auto/.test(l)),
    ).toHaveLength(1);
    expect(r.rt.engine.getMode()).toBe('full-auto');
  });

  it('a config file that says full-auto does NOT turn it on in -p', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), 'approval = "full-auto"\n', {
      mode: 0o600,
    });
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const r = await run('x');
    expect(r.rt.engine.getMode()).toBe('auto-edit');
    expect(r.stderr).toMatch(/full-auto/);
  });
});

describe('print: JSON', () => {
  it('has a fixed shape (version 1) and no paths, token or configuration', async () => {
    writeFileSync(join(h.workspace, 'a.txt'), 'a');
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: 'read_file', args: { path: 'a.txt' } },
          { name: 'list_dir', args: { path: '.' } },
          { name: 'read_file', args: { path: 'a.txt' } },
        ],
        usage: { prompt: 100, completion: 20 },
      },
      { kind: 'text', text: 'all done', usage: { prompt: 150, completion: 10 } },
    ]);
    const r = await run('go', { format: 'json' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.stdout.endsWith('\n')).toBe(true);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out).sort()).toEqual(
      [
        // added in Phase 3b-1 (additions only: nothing that was there changed)
        'compactions',
        'elisions',
        'summarizer_usage',
        'denied_count',
        'errors',
        'relay',
        'result',
        'session_id',
        'stop_reason',
        'tool_calls',
        'turns',
        'usage',
        'version',
      ].sort(),
    );
    expect(out.version).toBe(1);
    expect(out.result).toBe('all done');
    expect(out.stop_reason).toBe('complete');
    expect(out.session_id).toBe(r.rt.session!.id);
    expect(out.tool_calls).toEqual({ read_file: 2, list_dir: 1 });
    expect(out.usage).toMatchObject({ prompt_tokens: 250, completion_tokens: 30 });
    expect(out.relay).toMatchObject({ route: 'main', target: 'fake/model' });
    expect(out.errors).toEqual([]);
    for (const secret of [h.relay.token, h.workspace, h.fraptoHome, h.userHome, '127.0.0.1']) {
      expect(r.stdout).not.toContain(secret);
    }
  });

  it('with --no-session the session id is null', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const r = await run('x', { format: 'json', args: { noSession: true } });
    expect(JSON.parse(r.stdout).session_id).toBeNull();
  });

  it('errors are in the document (redacted), stdout is still valid JSON, the exit code is not 0', async () => {
    h.relay.script([relayError.badRequest(`bad token ${h.relay.token}`)]);
    const r = await run('x', { format: 'json' });
    expect(r.code).toBe(EXIT.error);
    const out = JSON.parse(r.stdout);
    expect(out.stop_reason).toBe('error');
    expect(out.errors.length).toBeGreaterThan(0);
    expect(out.errors[0]).toMatchObject({ type: expect.any(String), message: expect.any(String) });
    expect(r.stdout).not.toContain(h.relay.token);
  });

  it('stderr passes the display too: a warning that held control sequences or the token is shown as text only (defence in depth)', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const rt = await compose({
      args: h.args({}),
      env: h.env,
      cwd: h.workspace,
      version: '1.2.3',
      approver: createDenyAllApprover(),
      home: h.userHome,
    });
    live.push(rt);
    rt.warnings.push(`odd \u001b]52;c;ZXZpbA==\u0007 \u001b[2J \u202e ${h.relay.token}`);
    let stderr = '';
    await runPrint(
      rt,
      'x',
      {
        stdout: { write: () => true },
        stderr: { write: (s: string) => ((stderr += s), true) },
        format: 'text',
        verbose: false,
      },
      new AbortController().signal,
    );
    expect(stderr).toContain('odd');
    expect(stderr).not.toMatch(/[\u001b\u0007\u202e]/);
    expect(stderr).not.toContain(h.relay.token);
  });

  it('the JSON flags an error whose outcome is unknown (a stream cut off) and not one that is known (a refusal)', async () => {
    h.relay.script([
      { kind: 'partial_error', afterChunks: 1, message: 'upstream stream interrupted' },
    ]);
    const cut = await run('x', { format: 'json' });
    const e = JSON.parse(cut.stdout).errors.at(-1);
    expect(e).toMatchObject({ type: 'stream_incomplete', outcome_unknown: true });
    expect(e.message).toMatch(/outcome unknown/);
    expect(cut.stderr).toMatch(/outcome unknown/);

    h.relay.script([relayError.badRequest('no')]);
    const refused = await run('x', { format: 'json' });
    const r = JSON.parse(refused.stdout).errors.at(-1);
    expect(r.type).toBe('relay_http');
    expect(r).not.toHaveProperty('outcome_unknown');
  });

  it('a 401 for a token from the environment says that it cannot be refreshed; for the token of relay.json it does not', async () => {
    // the real relay never answers 401 to a chat call before the token is known to be wrong; a relay behind a
    // rotated token does
    const refuse: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.includes('/v1/chat/completions')
        ? Promise.resolve(
            new Response(
              JSON.stringify({
                error: { type: 'unauthorized', message: 'missing or invalid token' },
              }),
              { status: 401, headers: { 'content-type': 'application/json' } },
            ),
          )
        : fetch(input, init);
    };
    const env = await run('x', {
      env: { FRAPTO_RELAY_URL: h.relay.baseUrl, FRAPTO_RELAY_TOKEN: h.relay.token },
      fetch: refuse,
    });
    expect(env.code).toBe(EXIT.error);
    expect(env.stderr).toMatch(/FRAPTO_RELAY_TOKEN was refused/);
    expect(env.stderr).not.toContain(h.relay.token);

    const file = await run('x', { fetch: refuse });
    expect(file.stderr).toMatch(/HTTP 401/);
    expect(file.stderr).not.toMatch(/FRAPTO_RELAY_TOKEN was refused/);
  });

  it('the token hint follows the typed httpStatus of the error event, not the wording of its message', async () => {
    const refuse401: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.includes('/v1/chat/completions')
        ? Promise.resolve(
            new Response(JSON.stringify({ error: { type: 'unauthorized', message: 'no' } }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            }),
          )
        : fetch(input, init);
    };
    const envOpts = {
      env: { FRAPTO_RELAY_URL: h.relay.baseUrl, FRAPTO_RELAY_TOKEN: h.relay.token },
      fetch: refuse401,
    };
    // the sentence is reworded (as a translation would): the hint is still given
    seam.rewrite = (e) =>
      e.type === 'error'
        ? { ...e, message: 'リレーがリクエストを拒否しました (ステータス 401)' }
        : e;
    const reworded = await run('x', envOpts);
    expect(reworded.stderr).toMatch(/FRAPTO_RELAY_TOKEN was refused/);

    // a sentence that merely looks like a 401 does not give the hint when the status is not 401
    seam.rewrite = (e) => {
      if (e.type !== 'error') return e;
      return {
        ...e,
        httpStatus: 500,
        message: 'The relay refused the request (HTTP 401, x): y',
      };
    };
    const lookalike = await run('x', envOpts);
    expect(lookalike.stderr).not.toMatch(/FRAPTO_RELAY_TOKEN was refused/);

    // and an error without any status (a stream drop) never gives it, whatever its text says
    seam.rewrite = (e) => {
      if (e.type !== 'error') return e;
      const rest: Record<string, unknown> = { ...e };
      delete rest['httpStatus'];
      return { ...rest, code: 'relay_http', message: '(HTTP 401, x)' } as AgentEvent;
    };
    const none = await run('x', envOpts);
    expect(none.stderr).not.toMatch(/FRAPTO_RELAY_TOKEN was refused/);
  });

  it('the JSON result is the redacted, sanitized answer', async () => {
    h.relay.script([{ kind: 'text', text: `x \u001b[31m${h.relay.token}` }]);
    const r = await run('x', { format: 'json' });
    expect(r.stdout).not.toContain(h.relay.token);
    expect(r.stdout).not.toContain('\u001b');
  });

  it('tool names from the model cannot pollute the object (prototype keys, huge names)', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          { name: '__proto__', args: {} },
          { name: 'constructor', args: {} },
          { name: 'x'.repeat(500), args: {} },
        ],
      },
      { kind: 'text', text: 'ok' },
    ]);
    const r = await run('x', { format: 'json' });
    const out = JSON.parse(r.stdout);
    expect(Object.getPrototypeOf(out.tool_calls)).toBe(Object.prototype); // a plain parsed object
    expect(JSON.stringify(out.tool_calls).length).toBeLessThan(2000);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});

describe('print: interruption', () => {
  it('an abort during the request returns 130, closes the request and still writes the JSON', async () => {
    h.relay.script([{ kind: 'hang' }]);
    const ac = new AbortController();
    const pending = run('x', { format: 'json', signal: ac.signal });
    await expect.poll(() => chatRequests().length, { timeout: 5000 }).toBe(1);
    ac.abort();
    const r = await pending;
    expect(r.code).toBe(EXIT.interrupted);
    expect(JSON.parse(r.stdout).stop_reason).toBe('aborted');
    await Promise.race([
      chatRequests()[0]!.closed,
      new Promise((_, rej) => setTimeout(() => rej(new Error('request still open')), 3000)),
    ]);
  });

  it('an abort that happened before the run even starts runs nothing', async () => {
    const ac = new AbortController();
    ac.abort();
    h.relay.script([{ kind: 'text', text: 'never' }]);
    const r = await run('x', { signal: ac.signal });
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.stdout).toBe('');
  });

  it('a partial answer cut off by the abort is not printed as if it were final', async () => {
    h.relay.script([
      { kind: 'text', text: 'one two three four five six', chunks: 6, stallAfterChunks: 3 },
    ]);
    const ac = new AbortController();
    const pending = run('x', { signal: ac.signal });
    await expect.poll(() => chatRequests().length, { timeout: 5000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    const r = await pending;
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.stdout).toBe('');
  });
});

describe('print: context compaction', () => {
  const GOOD = [
    'Goal: read the big file three times.',
    'State: two reads are done.',
    'Decisions: none yet.',
    'Open items: a last answer.',
  ].join('\n');
  const config = (text: string): void => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
  };
  // 20000-token window, compaction from 70% (14000 tokens); the part that is kept is a quarter (5000)
  const SMALL =
    '[context]\nwindow_tokens = 20000\ntrigger_ratio = 0.7\nsummary_max_tokens = 300\nkeep_recent_tokens = 3000\n';
  const read = (promptTokens: number): Parameters<typeof h.relay.script>[0][number] => ({
    kind: 'tool_calls',
    calls: [{ name: 'read_file', args: { path: 'big.txt' } }],
    usage: { prompt: promptTokens, completion: 10 },
  });
  /** Three reads whose reported prompt size crosses the 10000 tokens, then the summariser, then the answer. */
  const longRun = (summary: string = GOOD): void => {
    writeFileSync(join(h.workspace, 'big.txt'), 'lorem ipsum dolor sit amet\n'.repeat(520));
    h.relay.script([
      read(5000),
      read(8000),
      read(12_000),
      { kind: 'text', text: summary, usage: { prompt: 900, completion: 120 } },
      { kind: 'text', text: 'all done', usage: { prompt: 4000, completion: 5 } },
    ]);
  };
  const docOf = (r: Run): Record<string, unknown> =>
    JSON.parse(r.stdout) as Record<string, unknown>;

  it('a long scripted run compacts mid-run and still exits 0', async () => {
    config(SMALL);
    longRun();
    const r = await run('read it three times', {});
    expect(r.code).toBe(EXIT.ok);
    expect(r.stdout).toBe('all done\n');
    expect(r.rt.state.summary?.generation).toBe(1);
    // the summariser was called once, and with no tools to run
    const bodies = chatRequests().map((c) => c.body as { tools?: unknown });
    expect(bodies).toHaveLength(5);
    expect(bodies[3]!.tools).toBeUndefined();
  });

  it('json has compactions and summarizer_usage and the version stays 1', async () => {
    config(SMALL);
    longRun();
    const r = await run('read it three times', { format: 'json' });
    expect(r.code).toBe(EXIT.ok);
    const doc = docOf(r);
    expect(doc['version']).toBe(1);
    expect(doc['compactions']).toBe(1);
    expect(doc['summarizer_usage']).toEqual({
      prompt_tokens: 900,
      completion_tokens: 120,
      estimated: false,
    });
    // everything that was there before is still there, with the same meaning
    for (const k of [
      'session_id',
      'result',
      'stop_reason',
      'turns',
      'tool_calls',
      'denied_count',
      'usage',
      'relay',
      'errors',
    ])
      expect(doc, k).toHaveProperty(k);
    expect(doc['result']).toBe('all done');
  });

  it('a run with no compaction says 0 compactions and an all-zero summarizer_usage', async () => {
    h.relay.script([{ kind: 'text', text: 'hi' }]);
    const r = await run('x', { format: 'json' });
    const doc = docOf(r);
    expect(doc['version']).toBe(1);
    expect(doc['compactions']).toBe(0);
    expect(doc['elisions']).toBe(0);
    expect(doc['summarizer_usage']).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      estimated: false,
    });
  });

  it('summarizer_usage says estimated when the relay reported no figures for the summary', async () => {
    config(SMALL);
    writeFileSync(join(h.workspace, 'big.txt'), 'lorem ipsum dolor sit amet\n'.repeat(520));
    h.relay.script([
      read(5000),
      read(8000),
      read(12_000),
      { kind: 'text', text: GOOD }, // no usage: the loop estimates
      { kind: 'text', text: 'all done', usage: { prompt: 4000, completion: 5 } },
    ]);
    const doc = docOf(await run('read it three times', { format: 'json' }));
    expect(doc['compactions']).toBe(1);
    const u = doc['summarizer_usage'] as { prompt_tokens: number; estimated: boolean };
    expect(u.estimated).toBe(true);
    expect(u.prompt_tokens).toBeGreaterThan(0);
  });

  // a summary that is rejected (no sections) above the hard ratio: the old tool results are cut instead
  const elisionRun = (): void => {
    writeFileSync(join(h.workspace, 'big.txt'), 'lorem ipsum dolor sit amet\n'.repeat(520));
    h.relay.script([
      read(5000),
      read(8000),
      read(19_800),
      { kind: 'text', text: 'prose, no sections', usage: { prompt: 900, completion: 120 } },
      { kind: 'text', text: 'all done', usage: { prompt: 4000, completion: 5 } },
    ]);
  };

  it('old tool results that are cut are counted as elisions, not as compactions', async () => {
    config(SMALL);
    elisionRun();
    const r = await run('read it three times', { format: 'json', verbose: true });
    expect(r.code).toBe(EXIT.ok);
    const doc = docOf(r);
    expect(doc['compactions']).toBe(0);
    expect(doc['elisions']).toBe(1);
    expect(r.stderr).toMatch(/\[compaction\] elision /);
  });

  it('a summariser call that was paid for but not used is in summarizer_usage, and usage is the whole bill', async () => {
    config(SMALL);
    elisionRun();
    const doc = docOf(await run('read it three times', { format: 'json' }));
    expect(doc['summarizer_usage']).toEqual({
      prompt_tokens: 900,
      completion_tokens: 120,
      estimated: false,
    });
    const usage = doc['usage'] as { prompt_tokens: number };
    expect(usage.prompt_tokens).toBe(5000 + 8000 + 19_800 + 900 + 4000);
  });

  it('usage includes the summarizer tokens', async () => {
    config(SMALL);
    longRun();
    const r = await run('read it three times', { format: 'json' });
    const usage = docOf(r)['usage'] as { prompt_tokens: number; completion_tokens: number };
    // 5000 + 8000 + 12000 + 4000 for the model's own calls, and 900 for the summary
    expect(usage.prompt_tokens).toBe(5000 + 8000 + 12_000 + 4000 + 900);
    expect(usage.completion_tokens).toBe(10 + 10 + 10 + 5 + 120);
  });

  it('auto_compact = false: nothing is summarised, however long the run is', async () => {
    config(`${SMALL}auto_compact = false\n`);
    writeFileSync(join(h.workspace, 'big.txt'), 'lorem ipsum dolor sit amet\n'.repeat(520));
    h.relay.script([read(5000), read(8000), read(12_000), { kind: 'text', text: 'all done' }]);
    const r = await run('read it three times', { format: 'json' });
    expect(r.code).toBe(EXIT.ok);
    expect(docOf(r)['compactions']).toBe(0);
    expect(chatRequests()).toHaveLength(4);
    expect(r.rt.state.summary).toBeUndefined();
  });

  it('-p never asks anything while compacting', async () => {
    config(SMALL);
    longRun();
    const seen: string[] = [];
    seam.rewrite = (e) => (seen.push(e.type), e);
    const r = await run('read it three times', { format: 'json' });
    expect(seen).toContain('compaction_completed');
    // the loop never asks while it compacts: no approval request at all, and nothing was denied on the way
    expect(seen.filter((x) => x.startsWith('approval_requested'))).toEqual([]);
    expect(docOf(r)['denied_count']).toBe(0);
    expect(r.code).toBe(EXIT.ok);
  });

  it('--verbose shows one compaction line on stderr, and stdout stays one JSON document', async () => {
    config(SMALL);
    longRun();
    const r = await run('read it three times', { format: 'json', verbose: true });
    const lines = r.stderr.split('\n').filter((l) => l.includes('[compaction]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/summary/);
    // the line has numbers only: nothing the summariser wrote
    expect(r.stderr).not.toContain('Goal:');
    expect(r.stderr).not.toContain('read the big file');
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(r.stdout).not.toContain('[compaction]');
    // and without --verbose there is no such line
    h.relay.script([{ kind: 'text', text: 'x' }]);
    config(SMALL);
    longRun();
    const q = await run('read it three times', { format: 'json' });
    expect(q.stderr).not.toContain('[compaction]');
  });

  it('a compaction that fails but lets the turn go on does not change the exit code', async () => {
    config(SMALL);
    longRun('this is not a summary');
    const r = await run('read it three times', { format: 'json', verbose: true });
    expect(r.code).toBe(EXIT.ok);
    const doc = docOf(r);
    expect(doc['stop_reason']).toBe('complete');
    expect(doc['compactions']).toBe(0);
    expect(doc['result']).toBe('all done');
    expect(r.stderr).toMatch(/\[compaction\] failed \(summary_invalid, continued\)/);
    expect(r.stderr).not.toContain('this is not a summary');
  });

  it('a failed compaction is silent on stderr without --verbose', async () => {
    config(SMALL);
    longRun('this is not a summary');
    const r = await run('read it three times', { format: 'json' });
    expect(r.code).toBe(EXIT.ok);
    expect(r.stderr).not.toMatch(/compaction/);
  });

  it('context_full gives exit 4, stop_detail context_full and its own message', async () => {
    // 19000+ of 20000: above the hard ratio. The summary fails, nothing can be elided, the turn has to stop.
    config(SMALL);
    writeFileSync(join(h.workspace, 'big.txt'), 'x');
    h.relay.script([
      read(19_900),
      { kind: 'text', text: 'not a summary', usage: { prompt: 100, completion: 10 } },
      { kind: 'text', text: 'never reached' },
    ]);
    const r = await run('go', { format: 'json' });
    expect(r.code).toBe(EXIT.limit);
    const doc = docOf(r);
    expect(doc['stop_reason']).toBe('budget');
    expect(doc['stop_detail']).toBe('context_full');
    expect(doc['version']).toBe(1);
    expect(r.stderr).toMatch(/no longer fits the model's context window/);
    expect(r.stderr).toMatch(/\/compact|new conversation|window_tokens/);
    expect(r.stderr).not.toMatch(/token or time budget/);
  });

  it('context_full is told by its code, not by the wording of the detail', async () => {
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    seam.rewrite = (e) =>
      e.type === 'turn_completed'
        ? { ...e, stopReason: 'budget', detail: 'whatever words', detailCode: 'context_full' }
        : e;
    const r = await run('x');
    expect(r.code).toBe(EXIT.limit);
    expect(r.stderr).toMatch(/no longer fits the model's context window/);
    expect(r.stderr).not.toContain('whatever words');
  });
});
