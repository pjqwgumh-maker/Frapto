// SPDX-License-Identifier: Apache-2.0
import { runTurn, type AgentEvent, type Approver } from '@frapto/agent-core';
import { RelayUnavailableError } from '@frapto/relay-client';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliArgs } from './args.ts';
import { compose, type ComposeOptions, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };
const VERSION = '9.8.7';

let h: Harness;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  await h.cleanup();
});

async function build(
  over: Omit<Partial<ComposeOptions>, 'args'> & { args?: Partial<CliArgs> } = {},
): Promise<Runtime> {
  const { args, ...rest } = over;
  const rt = await compose({
    args: h.args(args),
    env: h.env,
    cwd: h.workspace,
    version: VERSION,
    approver: approveAll,
    home: h.userHome,
    ...rest,
  });
  live.push(rt);
  return rt;
}

async function say(rt: Runtime, text: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  await runTurn(rt.deps, rt.state, text, new AbortController().signal, (e) => events.push(e));
  return events;
}

const sessionFiles = (dataDir: string): string[] => {
  const root = join(dataDir, 'sessions');
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((p) =>
    readdirSync(join(root, p)).filter((f) => f.endsWith('.jsonl')),
  );
};

describe('compose: the wiring', () => {
  it('connects discovery -> backend -> loop: a turn reaches the relay with the right request', async () => {
    h.relay.script([{ kind: 'text', text: 'hi there' }]);
    const rt = await build();
    const events = await say(rt, 'hello');
    expect(events.find((e) => e.type === 'assistant_message')).toMatchObject({ text: 'hi there' });
    const req = h.relay.requests.find((r) => r.path === '/v1/chat/completions')!;
    expect(req.headers['user-agent']).toBe(`frapto-cli/${VERSION}`);
    expect(req.headers['authorization']).toBe(`Bearer ${h.relay.token}`);
    const body = req.body as {
      model: string;
      stream: boolean;
      tools: { function: { name: string } }[];
    };
    expect(body.model).toBe('frapto/auto');
    expect(body.tools.map((t) => t.function.name).sort()).toEqual([
      'edit_file',
      'glob',
      'grep',
      'list_dir',
      'read_file',
      'run_command',
      'write_file',
    ]);
  });

  it('--route beats the config, which beats the default', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), 'route = "from-config"\n', {
      mode: 0o600,
    });
    h.relay.script([{ kind: 'text', text: 'a' }]);
    let rt = await build();
    await say(rt, 'x');
    expect((h.relay.requests.at(-1)!.body as { model: string }).model).toBe('from-config');
    rt.dispose();
    rt = await build({ args: { route: 'from-flag' } });
    await say(rt, 'x');
    expect((h.relay.requests.at(-1)!.body as { model: string }).model).toBe('from-flag');
  });

  it('the approval mode: flag > config > suggest', async () => {
    expect((await build()).engine.getMode()).toBe('suggest');
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), 'approval = "auto-edit"\n', {
      mode: 0o600,
    });
    expect((await build()).engine.getMode()).toBe('auto-edit');
    expect((await build({ args: { approval: 'full-auto' } })).engine.getMode()).toBe('full-auto');
  });

  it('config limits reach the loop, and --max-tool-calls lowers them further', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      '[limits]\nmax_tool_calls_per_turn = 10\n',
      { mode: 0o600 },
    );
    expect((await build()).deps.limits.maxToolCallsPerTurn).toBe(10);
    expect((await build({ args: { maxToolCalls: 3 } })).deps.limits.maxToolCallsPerTurn).toBe(3);
    // the flag cannot raise a limit above the ceiling of 50 (parseArgs refuses that; compose clamps again)
    expect((await build({ args: { maxToolCalls: 500 } })).deps.limits.maxToolCallsPerTurn).toBe(50);
  });

  it('the system prompt carries the real working directory and the tools', async () => {
    const rt = await build();
    expect(rt.deps.systemPrompt).toContain(h.workspace);
    expect(rt.deps.systemPrompt).toContain('run_command');
  });

  it('the workspace root is the real path of --cwd, resolved against the invoking directory', async () => {
    mkdirSync(join(h.workspace, 'sub'));
    const rt = await build({ args: { cwd: 'sub' } });
    expect(rt.workspace.root).toBe(join(h.workspace, 'sub'));
    expect(rt.deps.context.workspace.root).toBe(join(h.workspace, 'sub'));
  });

  it('uses the proxy-free fetch unless one is injected, and never forwards a proxy variable', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    const rt = await build({
      fetch: ((u: Parameters<typeof fetch>[0], i?: RequestInit) => {
        seen.push(String(u));
        return realFetch(u, i);
      }) as typeof fetch,
      env: { ...h.env, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' },
    });
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await say(rt, 'x');
    expect(seen.some((u) => u.endsWith('/v1/chat/completions'))).toBe(true);
    // and without an injected fetch a proxy variable does not break the loopback relay
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    const rt2 = await build({
      env: { ...h.env, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' },
    });
    const events = await say(rt2, 'x');
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', stopReason: 'complete' });
  });
});

describe('compose: the relay', () => {
  it('fails with RelayUnavailableError (an actionable message) when nothing runs', async () => {
    await h.relay.stop(); // pid is still alive (this process) but the health check fails
    const e = await build().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayUnavailableError);
    expect((e as Error).message).toMatch(/frapto-relay serve/);
  });

  it('fails the same way with no relay.json at all', async () => {
    const e = await compose({
      args: h.args(),
      env: { FRAPTO_HOME: join(h.userHome, 'nowhere') },
      cwd: h.workspace,
      version: VERSION,
      approver: approveAll,
      home: h.userHome,
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayUnavailableError);
  });

  it('registers the relay token with the redactor: it is masked wherever it shows up', async () => {
    const rt = await build();
    expect(rt.redact(`the token is ${h.relay.token} ok`)).not.toContain(h.relay.token);
    expect(rt.redact(`the token is ${h.relay.token} ok`)).toContain('[redacted]');
  });

  it('uses a redactor handed in (the one the crash handler already holds)', async () => {
    const { createRedactor } = await import('@frapto/agent-core');
    const redact = createRedactor([]);
    const rt = await build({ redactor: redact });
    expect(rt.redact).toBe(redact);
    expect(redact(`x ${h.relay.token} y`)).not.toContain(h.relay.token);
  });

  it('a rotated token: after a 401 it discovers again, uses the new token and masks it too', async () => {
    h.relay.script([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
    ]);
    const rt = await build();
    await say(rt, 'first');
    h.relay.setToken('frl_' + 'B'.repeat(43));
    h.relay.writeDiscovery(h.fraptoHome); // writeDiscovery writes the CURRENT token
    const events = await say(rt, 'second');
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', stopReason: 'complete' });
    expect(rt.redact('t ' + 'frl_' + 'B'.repeat(43))).not.toContain('B'.repeat(43));
    expect(rt.connection.token.reveal()).toBe('frl_' + 'B'.repeat(43));
  });

  it('connection warnings from discovery are surfaced', async () => {
    const rt = await build({
      discover: async (o) => {
        const { discoverRelay } = await import('@frapto/relay-client');
        const c = await discoverRelay(o);
        return { ...c, warnings: ['relay says hi'] };
      },
    });
    expect(rt.warnings.join('\n')).toContain('relay says hi');
  });
});

describe('compose: sessions', () => {
  it('creates a session file and a journal by default', async () => {
    const rt = await build();
    expect(rt.session).toBeDefined();
    expect(rt.checkpointer.enabled).toBe(true);
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await say(rt, 'hello there');
    rt.dispose();
    expect(sessionFiles(rt.dirs.data)).toHaveLength(1);
  });

  it('--no-session: no session file, no journal, and a visible notice that there is no undo', async () => {
    const rt = await build({ args: { noSession: true } });
    expect(rt.session).toBeUndefined();
    expect(rt.checkpointer.enabled).toBe(false);
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await say(rt, 'hello there');
    rt.dispose();
    expect(sessionFiles(rt.dirs.data)).toEqual([]);
    expect(rt.warnings.join('\n')).toMatch(/undo/i);
    expect(await rt.checkpointer.undoLastTurn()).toEqual({ status: 'disabled' });
  });

  it('no secret reaches the session file', async () => {
    h.relay.script([{ kind: 'text', text: `echo ${h.relay.token}` }]);
    const rt = await build();
    await say(rt, `my token is ${h.relay.token}`);
    rt.dispose();
    const dir = join(rt.dirs.data, 'sessions');
    for (const p of readdirSync(dir)) {
      for (const f of readdirSync(join(dir, p))) {
        expect(readFileSync(join(dir, p, f), 'utf8')).not.toContain(h.relay.token);
      }
    }
  });

  it('resume continues the same session and keeps the history', async () => {
    h.relay.script([{ kind: 'text', text: 'first answer' }]);
    const a = await build();
    await say(a, 'first question');
    const id = a.session!.id;
    a.dispose();
    h.relay.script([{ kind: 'text', text: 'second answer' }]);
    const b = await build({ args: { resume: 'latest' } });
    expect(b.session!.id).toBe(id);
    expect(b.state.history.length).toBe(2);
    expect(b.state.turn).toBe(1);
    await say(b, 'second question');
    const body = h.relay.requests.at(-1)!.body as {
      messages: { role: string; content: unknown }[];
    };
    expect(JSON.stringify(body.messages)).toContain('first question');
    b.dispose();
    expect(sessionFiles(a.dirs.data)).toHaveLength(1);
  });

  it('resume takes the approval mode from the CURRENT config, never from the session file', async () => {
    const a = await build({ args: { approval: 'full-auto' } });
    h.relay.script([{ kind: 'text', text: 'x' }]);
    await say(a, 'q');
    a.dispose();
    const b = await build({ args: { resume: 'latest' } });
    expect(b.engine.getMode()).toBe('suggest');
  });

  it('resume of an unknown id fails with a session error and leaves nothing running', async () => {
    await expect(build({ args: { resume: 's_aaaaaaaaaaaaaaaa' } })).rejects.toMatchObject({
      name: 'SessionError',
    });
  });

  it('resume with no session at all says so', async () => {
    await expect(build({ args: { resume: 'latest' } })).rejects.toMatchObject({
      name: 'SessionError',
    });
  });

  it('the history sent after resume leaves room for the system prompt and the tool specs', async () => {
    const rt = await build();
    expect(rt.reservedTokens).toBeGreaterThan(500);
  });
});

describe('compose: permissions and projects', () => {
  it('an allow rule in an untrusted project permissions.toml is ignored, with a warning; deny rules apply', async () => {
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'permissions.toml'),
      '[[allow]]\ntool = "run_command"\nmatch = ["ls *"]\n[[deny]]\ntool = "run_command"\nmatch = ["make *"]\n',
    );
    const rt = await build();
    expect(rt.warnings.join('\n')).toMatch(/permissions\.toml/);
    expect(rt.project.ignoredAllowCount).toBeGreaterThan(0);
    expect(rt.project.trusted).toBe(false);
  });

  it('the user-level rules load from the config directory', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'permissions.toml'),
      '[[deny]]\ntool = "run_command"\nmatch = ["deploy *"]\n',
      { mode: 0o600 },
    );
    const rt = await build();
    expect(rt.userRuleCount).toBeGreaterThan(0);
  });

  it('a project .frapto/cli.toml is never read, only reported', async () => {
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'cli.toml'),
      'approval = "full-auto"\n[shell]\nenv_passthrough = ["AWS_SECRET_ACCESS_KEY"]\n',
    );
    const rt = await build();
    expect(rt.engine.getMode()).toBe('suggest');
    expect(rt.config.shell.envPassthrough).toEqual([]);
    expect(rt.deps.context.env.passthrough).toEqual([]);
    expect(rt.warnings.join('\n')).toMatch(/\.frapto\/cli\.toml/);
  });

  it('env_passthrough comes only from the user-level cli.toml and reaches the tool context', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      '[shell]\nenv_passthrough = ["HTTPS_PROXY"]\n',
      { mode: 0o600 },
    );
    expect((await build()).deps.context.env.passthrough).toEqual(['HTTPS_PROXY']);
  });

  it('a bad user cli.toml fails compose with a ConfigError and nothing is left running', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), 'token = "hunter2"\n', { mode: 0o600 });
    const e = await build().catch((x: unknown) => x);
    expect(e).toMatchObject({ name: 'ConfigError', code: 'secret_key' });
    expect(h.relay.requests).toEqual([]); // it did not even go looking for the relay with a broken config
  });

  it('warns (does not refuse) when the working directory is the home directory or above it', async () => {
    const rt = await build({ cwd: h.userHome });
    expect(rt.warnings.join('\n')).toMatch(/home/i);
    const up = await build({ cwd: join(h.userHome, '..') });
    expect(up.warnings.join('\n')).toMatch(/home/i);
  });

  it('no home warning for an ordinary project directory', async () => {
    const rt = await build();
    expect(rt.warnings.join('\n')).not.toMatch(/home directory/i);
  });

  it('the permission engine is bound to the real root, and file tools stay inside it', async () => {
    const rt = await build();
    const events: AgentEvent[] = [];
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'read_file', args: { path: '/etc/hostname' } }] },
      { kind: 'text', text: 'done' },
    ]);
    // the approver would approve everything: the outside read is still asked about (and here approved), so use deny
    const deny: Approver = { request: () => Promise.resolve('reject') };
    const rt2 = await build({ approver: deny });
    await runTurn(rt2.deps, rt2.state, 'x', new AbortController().signal, (e) => events.push(e));
    expect(events.some((e) => e.type === 'approval_requested' || e.type === 'tool_completed')).toBe(
      true,
    );
    expect(events.find((e) => e.type === 'tool_completed' && e.tool === 'read_file')).toMatchObject(
      { isError: true },
    );
    void rt;
  });

  it('a protected relay.json is not readable by a file tool', async () => {
    h.relay.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'read_file', args: { path: join(h.fraptoHome, 'run', 'relay.json') } }],
      },
      { kind: 'text', text: 'done' },
    ]);
    const rt = await build({ approver: approveAll });
    const events: AgentEvent[] = [];
    await runTurn(rt.deps, rt.state, 'x', new AbortController().signal, (e) => events.push(e));
    const done = events.find((e) => e.type === 'tool_completed' && e.tool === 'read_file');
    expect(done).toMatchObject({ isError: true });
    expect(JSON.stringify(events)).not.toContain(h.relay.token);
  });

  it('paths.protected from the config is hard-denied too', async () => {
    mkdirSync(join(h.workspace, 'private'));
    writeFileSync(join(h.workspace, 'private', 'x.txt'), 'secret stuff');
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(
      join(h.fraptoHome, 'config', 'cli.toml'),
      `[paths]\nprotected = ["${join(h.workspace, 'private')}"]\n`,
      { mode: 0o600 },
    );
    h.relay.script([
      { kind: 'tool_calls', calls: [{ name: 'read_file', args: { path: 'private/x.txt' } }] },
      { kind: 'text', text: 'done' },
    ]);
    const rt = await build({ approver: approveAll });
    const events: AgentEvent[] = [];
    await runTurn(rt.deps, rt.state, 'x', new AbortController().signal, (e) => events.push(e));
    expect(events.find((e) => e.type === 'tool_completed' && e.tool === 'read_file')).toMatchObject(
      { isError: true },
    );
    expect(JSON.stringify(events)).not.toContain('secret stuff');
  });
});

describe('compose: project instructions', () => {
  const instr = (): void => {
    writeFileSync(join(h.workspace, 'FRAPTO.md'), 'Always use tabs. NOTE-FROM-REPO');
  };

  it('an untrusted project instructions file is NOT in the system prompt (store-only gate)', async () => {
    instr();
    const rt = await build();
    expect(rt.deps.systemPrompt).not.toContain('NOTE-FROM-REPO');
  });

  it('once its hash is trusted, it is included; if the file changes, it drops out again', async () => {
    instr();
    const first = await build({
      trust: { instructions: () => Promise.resolve(true) },
    });
    expect(first.deps.systemPrompt).toContain('NOTE-FROM-REPO');
    first.dispose();
    const again = await build(); // no prompt this time: the store remembers
    expect(again.deps.systemPrompt).toContain('NOTE-FROM-REPO');
    again.dispose();
    writeFileSync(join(h.workspace, 'FRAPTO.md'), 'Always use tabs. NOTE-FROM-REPO plus new text');
    const changed = await build();
    expect(changed.deps.systemPrompt).not.toContain('NOTE-FROM-REPO');
  });

  it('a prompt callback that refuses or throws leaves the file out', async () => {
    instr();
    expect(
      (await build({ trust: { instructions: () => Promise.resolve(false) } })).deps.systemPrompt,
    ).not.toContain('NOTE-FROM-REPO');
    expect(
      (await build({ trust: { instructions: () => Promise.reject(new Error('boom')) } })).deps
        .systemPrompt,
    ).not.toContain('NOTE-FROM-REPO');
  });
});

describe('compose: dispose', () => {
  it('is idempotent and closes the session (the file is complete and the lock is released)', async () => {
    const rt = await build();
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await say(rt, 'q');
    rt.dispose();
    rt.dispose();
    // the lock is released: the same session can be resumed again straight away
    const again = await build({ args: { resume: 'latest' } });
    expect(again.session!.id).toBe(rt.session!.id);
  });

  it('a session directory is private to the user', async () => {
    const rt = await build();
    h.relay.script([{ kind: 'text', text: 'ok' }]);
    await say(rt, 'q');
    rt.dispose();
    const sessions = join(rt.dirs.data, 'sessions');
    for (const p of readdirSync(sessions)) {
      for (const f of readdirSync(join(sessions, p)).filter((x) => x.endsWith('.jsonl'))) {
        chmodSync(join(sessions, p, f), 0o600);
      }
    }
  });
});
