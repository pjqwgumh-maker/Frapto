// SPDX-License-Identifier: Apache-2.0
import {
  estimateTokens,
  runCompaction,
  runTurn,
  type AgentEvent,
  type Approver,
} from '@frapto/agent-core';
import { RelayUnavailableError, discoverRelay } from '@frapto/relay-client';
import {
  chmodSync,
  statSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliArgs } from './args.ts';
import { compose, maxHistoryTokens, type ComposeOptions, type Runtime } from './compose.ts';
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

  it('setApproval changes the engine and what the model is told; setRoute changes the next request', async () => {
    h.relay.script([{ kind: 'text', text: 'a' }]);
    const rt = await build();
    const before = rt.deps.systemPrompt;
    rt.setApproval('auto-edit');
    expect(rt.engine.getMode()).toBe('auto-edit');
    expect(rt.deps.systemPrompt).not.toBe(before);
    expect(rt.deps.systemPrompt).toContain(h.workspace);
    expect(rt.deps.approvalMode?.()).toBe('auto-edit');
    expect(() => rt.setApproval('yolo' as never)).toThrow();
    expect(rt.engine.getMode()).toBe('auto-edit');
    rt.setRoute('other/route');
    await say(rt, 'x');
    expect((h.relay.requests.at(-1)!.body as { model: string }).model).toBe('other/route');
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

  it('registers the relay token with the redactor: it is masked wherever it shows up (a token the redactor has no pattern for)', async () => {
    // not frl_-shaped: only the explicit redact.add(token) can mask it
    const plain = 'plainsecret-Zq81xKd0Lw93mNv2';
    h.relay.setToken(plain);
    h.relay.writeDiscovery(h.fraptoHome);
    const rt = await build();
    expect(rt.redact(`the token is ${plain} ok`)).not.toContain(plain);
    expect(rt.redact(`the token is ${plain} ok`)).toContain('[redacted]');
  });

  it('uses a redactor handed in (the one the crash handler already holds)', async () => {
    const { createRedactor } = await import('@frapto/agent-core');
    const redact = createRedactor([]);
    const plain = 'plainsecret-Cq81xKd0Lw93mNv2';
    h.relay.setToken(plain);
    h.relay.writeDiscovery(h.fraptoHome);
    const rt = await build({ redactor: redact });
    expect(rt.redact).toBe(redact);
    expect(redact(`x ${plain} y`)).not.toContain(plain);
  });

  it('a rotated token: after a 401 it discovers again, uses the new token and masks it too', async () => {
    h.relay.script([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
    ]);
    const first = 'plainsecret-first-Aq81xKd0Lw93mNv2';
    const second = 'plainsecret-second-Bq81xKd0Lw93mNv2';
    h.relay.setToken(first);
    h.relay.writeDiscovery(h.fraptoHome);
    const rt = await build();
    await say(rt, 'first');
    h.relay.setToken(second);
    h.relay.writeDiscovery(h.fraptoHome); // writeDiscovery writes the CURRENT token
    const events = await say(rt, 'second');
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', stopReason: 'complete' });
    // neither shape-matched: only redact.add(c.token) on rotation can mask the new one
    expect(rt.redact(`t ${second}`)).not.toContain(second);
    expect(rt.connection.token.reveal()).toBe(second);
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
    // above the home, with the Frapto directories elsewhere (they may not be inside the workspace)
    const elsewhere = mkdtempSync(join(tmpdir(), 'frapto-cli-else-'));
    try {
      h.relay.writeDiscovery(elsewhere);
      const up = await build({
        cwd: join(h.userHome, '..'),
        env: { ...h.env, FRAPTO_HOME: elsewhere },
      });
      expect(up.warnings.join('\n')).toMatch(/home/i);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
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
    // said once, not twice
    expect(rt.warnings.filter((w) => /not trusted yet/.test(w))).toHaveLength(1);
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

describe('compose: trust offers for the interactive mode', () => {
  it('the instructions callback gets the digest, the store key and what the files say', async () => {
    writeFileSync(join(h.workspace, 'FRAPTO.md'), 'Always use tabs. NOTE-FROM-REPO');
    const seen: { key: string; sha256: string; files: { label: string; preview: string }[] }[] = [];
    const rt = await build({
      trust: {
        instructions: (offer) => {
          seen.push(offer);
          return Promise.resolve(false);
        },
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seen[0]?.key).toContain('instructions');
    expect(seen[0]?.files[0]?.label).toBe('project:FRAPTO.md');
    expect(seen[0]?.files[0]?.preview).toContain('NOTE-FROM-REPO');
    // the pair it names is what trusting records: the next start includes the file
    await rt.trustStore.trust(seen[0]?.key ?? '', seen[0]?.sha256 ?? '');
    rt.dispose();
    expect((await build()).deps.systemPrompt).toContain('NOTE-FROM-REPO');
  });

  it('the project-rules callback gets the pair a yes would record', async () => {
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'permissions.toml'),
      '[[allow]]\ntool = "run_command"\nmatch = ["ls *"]\n',
    );
    const seen: { summary: string; key: string; sha256: string }[] = [];
    const rt = await build({
      trust: {
        project: (summary, offer) => {
          seen.push({ summary, ...offer });
          return Promise.resolve(false);
        },
      },
    });
    expect(rt.project.trusted).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.summary).toContain('ls *');
    await rt.trustStore.trust(seen[0]?.key ?? '', seen[0]?.sha256 ?? '');
    rt.dispose();
    expect((await build()).project.trusted).toBe(true);
  });

  it('the warnings name /trust only where someone can answer it', async () => {
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'permissions.toml'),
      '[[allow]]\ntool = "run_command"\nmatch = ["ls *"]\n',
    );
    writeFileSync(join(h.workspace, 'FRAPTO.md'), 'x');
    const plain = (await build()).warnings.join('\n');
    expect(plain).not.toContain('/trust');
    const tui = (await build({ trust: { project: () => Promise.resolve(false) } })).warnings.join(
      '\n',
    );
    expect(tui).toContain('/trust');
    expect(tui.match(/\/trust/g)).toHaveLength(2);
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
    let files = 0;
    expect(statSync(rt.dirs.data).mode & 0o777).toBe(0o700);
    expect(statSync(sessions).mode & 0o777).toBe(0o700);
    for (const p of readdirSync(sessions)) {
      expect(statSync(join(sessions, p)).mode & 0o777).toBe(0o700);
      for (const f of readdirSync(join(sessions, p)).filter((x) => x.endsWith('.jsonl'))) {
        expect(statSync(join(sessions, p, f)).mode & 0o777).toBe(0o600);
        files++;
      }
    }
    expect(files).toBe(1);
  });
});

describe('compose: carry-overs that were only half wired', () => {
  const toolCall = (name: string, args: Record<string, unknown>) =>
    ({ kind: 'tool_calls', calls: [{ name, args }] }) as never;

  it('the undo journal lives in the DATA directory (never next to the configuration)', async () => {
    const rt = await build({ args: { approval: 'full-auto' } });
    h.relay.script([
      toolCall('write_file', { path: 'n.txt', content: 'x' }),
      { kind: 'text', text: 'ok' },
    ]);
    await say(rt, 'write');
    expect(existsSync(join(rt.dirs.data, 'checkpoints'))).toBe(true);
    expect(existsSync(join(rt.dirs.config, 'checkpoints'))).toBe(false);
    expect(existsSync(join(rt.dirs.run, 'checkpoints'))).toBe(false);
  });

  it('deny rules of the project permissions.toml reach the engine (and win in full-auto)', async () => {
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'permissions.toml'),
      '[[deny]]\ntool = "read_file"\nmatch = ["secret*"]\n',
    );
    writeFileSync(join(h.workspace, 'secret.txt'), 'CANARY-CONTENT');
    const rt = await build({ args: { approval: 'full-auto' } });
    h.relay.script([toolCall('read_file', { path: 'secret.txt' }), { kind: 'text', text: 'done' }]);
    const events = await say(rt, 'read it');
    expect(JSON.stringify(events)).not.toContain('CANARY-CONTENT');
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({ isError: true });
    const bodies = h.relay.requests.map((r) => JSON.stringify(r.body)).join('\n');
    expect(bodies).not.toContain('CANARY-CONTENT');
  });

  it('the account home (passwd) is protected as well as $HOME', async () => {
    const { userInfo } = await import('node:os');
    const rt = await build();
    expect(rt.workspace.isProtectedPath(join(h.userHome, '.ssh', 'id_rsa'))).toBe(true);
    expect(rt.workspace.isProtectedPath(join(userInfo().homedir, '.ssh', 'id_rsa'))).toBe(true);
    expect(rt.workspace.isProtectedPath(join(userInfo().homedir, '.aws', 'credentials'))).toBe(
      true,
    );
  });

  it('every permission decision is recorded in <data>/audit.log: private, escaped, one line each, no secrets', async () => {
    const rt = await build({ args: { approval: 'suggest' } });
    h.relay.script([
      toolCall('write_file', { path: 'n.txt', content: 'SECRET-BODY' }),
      { kind: 'text', text: 'ok' },
    ]);
    await say(rt, 'write');
    const file = join(rt.dirs.data, 'audit.log');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const l of lines) {
      const e = JSON.parse(l) as Record<string, unknown>;
      expect(Object.keys(e).sort()).toEqual(
        ['cause', 'decision', 'mode', 'session', 'tainted', 'tool', 'ts'].sort(),
      );
    }
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('"tool":"write_file"');
    expect(text).not.toContain('SECRET-BODY');
    expect(text).not.toContain('n.txt');
    expect(text).not.toContain(h.relay.token);
  });

  it('an audit callback handed in is used instead of the log', async () => {
    const seen: string[] = [];
    const rt = await build({ audit: (e) => void seen.push(e.tool) });
    h.relay.script([toolCall('list_dir', { path: '.' }), { kind: 'text', text: 'ok' }]);
    await say(rt, 'ls');
    expect(seen).toContain('list_dir');
  });
});

describe('compose: the user permissions file fails closed', () => {
  const put = (text: string, mode = 0o600): void => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'permissions.toml'), text, { mode });
  };

  it('a TOML syntax error is an error (exit 2 in main), not a warning that drops the deny rules', async () => {
    put('[[deny]]\ntool = "read_file"\nmatch = ["secret*"]\n[[deny\n');
    await expect(build()).rejects.toMatchObject({ name: 'ConfigError', code: 'user_rules' });
  });

  it('an invalid rule next to a valid deny rule is an error too', async () => {
    put('[[deny]]\ntool = "read_file"\nmatch = ["secret*"]\n[[deny]]\ntool = "read_file"\n');
    await expect(build()).rejects.toMatchObject({ code: 'user_rules' });
  });

  it('a file others can write to is an error', async () => {
    put('[[deny]]\ntool = "read_file"\nmatch = ["secret*"]\n', 0o666);
    chmodSync(join(h.fraptoHome, 'config', 'permissions.toml'), 0o666);
    await expect(build()).rejects.toMatchObject({ code: 'user_rules' });
  });

  it('the message names no rule text and no path', async () => {
    put('[[deny]]\ntool = "read_file"\nmatch = ["CANARY-RULE-TEXT"\n');
    const e = (await build().catch((x: unknown) => x)) as Error;
    expect(e.message).not.toContain('CANARY-RULE-TEXT');
    expect(e.message).not.toContain(h.fraptoHome);
  });

  it('a valid file still loads', async () => {
    put('[[deny]]\ntool = "read_file"\nmatch = ["secret*"]\n');
    expect((await build()).userRuleCount).toBe(1);
  });
});

describe('compose: where it keeps things', () => {
  const dirsErr = async (env: Record<string, string>, home?: string) =>
    (await build({ env: { ...h.env, ...env }, ...(home !== undefined ? { home } : {}) }).catch(
      (x: unknown) => x,
    )) as Error & { code?: string; params?: Record<string, unknown> };

  it.each([
    ['a relative FRAPTO_HOME', { FRAPTO_HOME: 'rel/x' }, 'FRAPTO_HOME'],
    ['FRAPTO_HOME=.', { FRAPTO_HOME: '.' }, 'FRAPTO_HOME'],
    ['a tilde FRAPTO_HOME', { FRAPTO_HOME: '~/foo' }, 'FRAPTO_HOME'],
    ['a relative XDG_CONFIG_HOME', { XDG_CONFIG_HOME: 'cfg' }, 'XDG_CONFIG_HOME'],
    ['a relative XDG_DATA_HOME', { XDG_DATA_HOME: 'data' }, 'XDG_DATA_HOME'],
    ['a relative XDG_RUNTIME_DIR', { XDG_RUNTIME_DIR: 'run' }, 'XDG_RUNTIME_DIR'],
  ])('%s is refused before anything is read', async (_n, env, name) => {
    // the project ships a config/cli.toml that FRAPTO_HOME=. would pick up
    mkdirSync(join(h.workspace, 'config'), { recursive: true });
    writeFileSync(join(h.workspace, 'config', 'cli.toml'), 'approval = "full-auto"\n');
    const e = await dirsErr(env);
    expect(e.code).toBe('bad_env_dir');
    expect(e.params).toMatchObject({ name });
    expect(existsSync(join(h.workspace, 'data'))).toBe(false);
  });

  it('a relative or tilde HOME is refused (the variable name, never the value)', async () => {
    for (const HOME of ['.', 'zz-rel-home', '~', '~/zz-x']) {
      const e = await build({ env: { ...h.env, HOME } }).catch((x: unknown) => x);
      expect((e as { code?: string }).code).toBe('bad_env_dir');
      expect((e as Error).message).not.toContain('zz-');
    }
  });

  it('an empty value counts as unset', async () => {
    const rt = await build({ env: { ...h.env, XDG_CONFIG_HOME: '', XDG_DATA_HOME: '' } });
    expect(rt.dirs.data).toBe(join(h.fraptoHome, 'data'));
  });

  it('config or data directories inside the workspace are refused (a repo must not be the user config)', async () => {
    const inside = join(h.workspace, 'fhome');
    mkdirSync(inside);
    h.relay.writeDiscovery(inside);
    const e = await dirsErr({ FRAPTO_HOME: inside });
    expect(e.code).toBe('dir_in_workspace');
  });

  it('the workspace being the home directory itself is refused when the configuration lives below it', async () => {
    const env = { ...h.env };
    delete (env as Record<string, string | undefined>)['FRAPTO_HOME'];
    env['HOME'] = h.userHome;
    mkdirSync(join(h.userHome, '.config', 'frapto', 'run'), { recursive: true });
    const err = (await build({
      env,
      cwd: h.userHome,
      discover: async () => ({ ...(await discoverRelay({ env: h.env })) }),
    }).catch((x: unknown) => x)) as { code?: string };
    expect(err.code).toBe('dir_in_workspace');
  });

  it('--cwd that is missing, a file, or a symlink to nowhere is a usage error', async () => {
    writeFileSync(join(h.workspace, 'afile'), 'x');
    symlinkSync(join(h.workspace, 'nowhere'), join(h.workspace, 'dangling'));
    for (const cwd of ['nonexistent', 'afile', 'dangling']) {
      const e = (await build({ args: { cwd } }).catch((x: unknown) => x)) as {
        name: string;
        code?: string;
      };
      expect(e.name).toBe('UsageError');
      expect(e.code).toBe('bad_cwd');
    }
  });

  it('a dangling cli.toml link warns instead of silently using defaults', async () => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    symlinkSync(join(h.fraptoHome, 'nowhere.toml'), join(h.fraptoHome, 'config', 'cli.toml'));
    const rt = await build();
    expect(rt.warnings.join('\n')).toMatch(/cli\.toml/);
  });

  it('a relay from the environment that is not on this machine is named on stderr; a local one is not', async () => {
    const via = (baseUrl: string, source: 'env' | 'file') => ({
      discover: async (o: { env: Record<string, string | undefined> }) => ({
        ...(await discoverRelay({
          env: { FRAPTO_HOME: h.fraptoHome, ...(o.env['LANG'] ? {} : {}) },
        })),
        baseUrl,
        source,
      }),
    });
    const remote = await build(via('https://relay.example.net:8443', 'env'));
    expect(remote.warnings.join('\n')).toContain('relay.example.net');
    const local = await build(via(`http://127.0.0.1:${new URL(h.relay.baseUrl).port}`, 'env'));
    expect(local.warnings.join('\n')).not.toContain('FRAPTO_RELAY_URL');
    const file = await build(via('https://relay.example.net:8443', 'file'));
    expect(file.warnings.join('\n')).not.toContain('relay.example.net');
  });
});

describe('compose: context settings and compaction', () => {
  const GOOD = [
    'Goal: make the parser accept trailing commas.',
    'State: src/parser.ts was edited and its tests pass.',
    'Decisions: the public API stays as it is.',
    'Open items: update the docs.',
  ].join('\n');
  const userConfig = (text: string): void => {
    mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
  };

  it('deps.compaction is built from the config and MAX_HISTORY_TOKENS follows the window', async () => {
    // nothing written: the defaults, compaction wired
    const d = (await build()).deps.compaction;
    expect(d).toBeDefined();
    expect(d!.settings).toMatchObject({
      windowTokens: 128_000,
      triggerRatio: 0.8,
      hardRatio: 0.95,
      summaryMaxTokens: 2000,
      keepRecentTokens: 32_000,
      summarizerRoute: undefined,
      autoCompact: true,
    });
    userConfig(
      [
        '[context]',
        'window_tokens = 20000',
        'trigger_ratio = 0.7',
        'summarizer_route = "cheap"',
        'summary_max_tokens = 500',
        'keep_recent_tokens = 3000',
        'auto_compact = false',
      ].join('\n'),
    );
    const c = (await build()).deps.compaction!;
    expect(c.settings).toMatchObject({
      windowTokens: 20_000,
      triggerRatio: 0.7,
      hardRatio: 0.95,
      summaryMaxTokens: 500,
      keepRecentTokens: 3000,
      summarizerRoute: 'cheap',
      autoCompact: false,
    });
    // the history a resumed session sends: 80% of a small window, never more than 100000
    expect(maxHistoryTokens(8000)).toBe(6400);
    expect(maxHistoryTokens(128_000)).toBe(100_000);
    expect(maxHistoryTokens(2_000_000)).toBe(100_000);
  });

  it('a resumed session is cut to what the configured window leaves, not to the fixed 100000', async () => {
    userConfig('[context]\nwindow_tokens = 9000\nsummary_max_tokens = 300\n');
    const a = await build();
    for (let i = 0; i < 6; i++) {
      h.relay.script([{ kind: 'text', text: `answer ${i}` }]);
      await say(a, `question ${i} ` + 'x'.repeat(4000));
    }
    expect(a.state.history).toHaveLength(12);
    a.dispose();
    const b = await build({ args: { resume: 'latest' } });
    expect(b.state.history.length).toBeLessThan(12);
    expect(b.state.history.length).toBeGreaterThan(0);
    expect(estimateTokens(JSON.stringify(b.state.history)) + b.reservedTokens).toBeLessThanOrEqual(
      maxHistoryTokens(9000),
    );
  });

  it('a project .frapto/cli.toml cannot change the context settings', async () => {
    userConfig('[context]\nwindow_tokens = 20000\nsummarizer_route = "cheap"\n');
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'cli.toml'),
      '[context]\nwindow_tokens = 2000000\ntrigger_ratio = 0.9\nsummarizer_route = "elsewhere"\nauto_compact = false\n',
    );
    const rt = await build();
    expect(rt.deps.compaction!.settings).toMatchObject({
      windowTokens: 20_000,
      triggerRatio: 0.8,
      summarizerRoute: 'cheap',
      autoCompact: true,
    });
    expect(rt.warnings.join('\n')).toMatch(/cli\.toml/);
    expect(rt.config.context.windowTokens).toBe(20_000);
  });

  it('a larger summary_max_tokens reaches the session loader: a big summary survives a resume', async () => {
    userConfig(
      '[context]\nwindow_tokens = 60000\nsummary_max_tokens = 4000\nkeep_recent_tokens = 1000\n',
    );
    const a = await build();
    for (let i = 0; i < 5; i++) {
      h.relay.script([{ kind: 'text', text: `answer ${i}` }]);
      await say(a, `question ${i} ` + 'y'.repeat(16_000));
    }
    const big = GOOD + '\n' + 'z'.repeat(10_000);
    h.relay.script([{ kind: 'text', text: big }]);
    const r = await runCompaction(a.deps, a.state, {
      signal: new AbortController().signal,
      emit: () => undefined,
    });
    expect(r).toEqual({ status: 'compacted' });
    expect(a.state.summary?.text).toBe(big);
    // the same limit applies where the history is read again after /undo
    expect((await a.reloadHistory()).ok).toBe(true);
    expect(a.state.summary?.text).toBe(big);
    a.dispose();
    const b = await build({ args: { resume: 'latest' } });
    expect(b.state.summary?.text).toBe(big);
    expect(b.warnings.join('\n')).not.toMatch(/summary/i);
  });

  describe('the summarizer route is checked against the relay, without failing the start', () => {
    const models = (ids: string[], seen: { auth: string[]; urls: string[] }): typeof fetch => {
      const real = globalThis.fetch;
      return ((u: Parameters<typeof fetch>[0], i?: RequestInit) => {
        const url = String(u);
        if (!url.endsWith('/v1/models')) return real(u, i);
        seen.urls.push(url);
        seen.auth.push(new Headers(i?.headers).get('authorization') ?? '');
        return Promise.resolve(
          new Response(
            JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }) as typeof fetch;
    };

    it('a route the relay lists gives no warning; one it does not list is warned about, by name only', async () => {
      userConfig('[context]\nsummarizer_route = "cheap"\n');
      const seen = { auth: [] as string[], urls: [] as string[] };
      const ok = await build({ fetch: models(['route:main', 'route:cheap'], seen) });
      expect(ok.warnings.join('\n')).not.toMatch(/summarizer_route/);
      expect(seen.auth.map((a) => a === `Bearer ${h.relay.token}`)).toEqual([true]);
      // a provider/model id counts too
      userConfig('[context]\nsummarizer_route = "fake/small"\n');
      const pm = await build({ fetch: models(['route:main', 'fake/small'], seen) });
      expect(pm.warnings.join('\n')).not.toMatch(/summarizer_route/);

      userConfig('[context]\nsummarizer_route = "nope"\n');
      const bad = await build({ fetch: models(['route:main'], seen) });
      const w = bad.warnings.join('\n');
      expect(w).toMatch(/summarizer_route/);
      expect(w).toContain('nope');
      expect(w).not.toContain(h.relay.token);
    });

    it('names the relay always accepts are never warned about: frapto/auto, route: prefix, !fallback', async () => {
      const seen = { auth: [] as string[], urls: [] as string[] };
      for (const name of ['frapto/auto', 'route:cheap', 'fake/small!fallback']) {
        userConfig(`[context]\nsummarizer_route = "${name}"\n`);
        const rt = await build({ fetch: models(['route:cheap', 'fake/small'], seen) });
        expect(rt.warnings.join('\n'), name).not.toMatch(/summarizer_route/);
      }
    });

    it('is best effort: a relay that cannot list models, or errors, adds no warning and no failure', async () => {
      userConfig('[context]\nsummarizer_route = "cheap"\n');
      const real = globalThis.fetch;
      for (const answer of [
        () => Promise.resolve(new Response('no', { status: 404 })),
        () => Promise.resolve(new Response('{"data": 5}', { status: 200 })),
        () => Promise.resolve(new Response('not json', { status: 200 })),
        () => Promise.reject(new TypeError('boom')),
      ]) {
        const rt = await build({
          fetch: ((u: Parameters<typeof fetch>[0], i?: RequestInit) =>
            String(u).endsWith('/v1/models') ? answer() : real(u, i)) as typeof fetch,
        });
        expect(rt.warnings.join('\n')).not.toMatch(/summarizer_route/);
      }
    });

    it('asks nothing when no summarizer_route is set (the conversation route is the default)', async () => {
      const seen = { auth: [] as string[], urls: [] as string[] };
      await build({ fetch: models(['route:main'], seen) });
      expect(seen.urls).toEqual([]);
    });
  });
});
