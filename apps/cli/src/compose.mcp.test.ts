// SPDX-License-Identifier: Apache-2.0
//
// compose and MCP: the servers of the USER's cli.toml (and nothing else) are started in the background, their tools
// join the registry as `mcp__server__tool` with `alwaysAsk`, a failure of any kind is a warning and never stops the
// session, and the sandbox, the mark, the redactor and the private directory are the ones compose owns. The servers
// are the fake MCP server of agent-core's test kit, started for real; no assert depends on how long anything takes.
import {
  isChildMark,
  newChildMark,
  McpManager,
  ServerSpawnError,
  ToolRegistry,
  type Approver,
  type McpLauncher,
  type McpStartResult,
  type SandboxStatus,
  type Tool,
  type ToolContext,
} from '@frapto/agent-core';
import {
  killAllWith,
  processesWith,
  waitFor,
  writeFakeServer,
} from '@frapto/agent-core/mcp/testing';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compose, type ComposeOptions, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };
const BUILTINS = [
  'read_file',
  'list_dir',
  'glob',
  'grep',
  'write_file',
  'edit_file',
  'run_command',
];

let h: Harness;
let seq = 0;
let tag = '';
let script = '';
let scratch = '';
const live: Runtime[] = [];
const tags: string[] = [];
const scratchDirs: string[] = [];
beforeEach(async () => {
  h = await startHarness();
  seq++;
  tag = `frapto-cmpmcp-${process.pid}-${seq}`;
  tags.push(tag);
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpmcp-')));
  script = writeFakeServer(join(scratch, 'bin'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const rt of live.splice(0)) {
    rt.dispose();
    await rt.mcp?.stop();
  }
  for (const t of tags.splice(0)) killAllWith(t);
  rmSync(scratch, { recursive: true, force: true });
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  await h.cleanup();
});

/** One `[mcp.servers.<name>]` table that starts the fake server in `mcp` mode. */
function server(name: string, cfg: object = {}, extra = ''): string {
  const args = [script, 'mcp', JSON.stringify({ ...cfg, tag })];
  return [
    `[mcp.servers.${name}]`,
    `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify(args)}`,
    extra,
    '',
  ].join('\n');
}
function config(text: string): void {
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}
async function build(over: Partial<ComposeOptions> = {}): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ noSession: true }),
    env: h.env,
    cwd: h.workspace,
    version: '9.8.7',
    approver: approveAll,
    home: h.userHome,
    ...over,
  });
  live.push(rt);
  return rt;
}
const ctx = (): ToolContext =>
  ({
    signal: new AbortController().signal,
    turn: 1,
    toolCallId: 'call_mcp',
  }) as unknown as ToolContext;
async function call(rt: Runtime, name: string, args: object = {}) {
  const tool = rt.deps.tools.get(name) as Tool;
  expect(tool).toBeDefined();
  return tool.run(tool.parse(args), ctx());
}
const names = (rt: Runtime): string[] => rt.deps.tools.names();
const alive = (): number => processesWith(tag).length;

describe('compose: MCP servers', () => {
  it('with no servers configured nothing starts and the tool list is the builtin list', async () => {
    config('');
    const rt = await build();
    expect(rt.mcp).toBeUndefined();
    expect(names(rt)).toEqual(BUILTINS);
    await expect(rt.mcpReady).resolves.toEqual([]);
    expect(names(rt)).toEqual(BUILTINS);
    // nothing was made for servers either
    expect(existsSync(join(h.fraptoHome, 'data', 'mcp'))).toBe(false);
    expect(rt.warnings.join('\n')).not.toMatch(/mcp/i);
  });

  it("a configured server's tools join the registry as mcp__server__tool, always asking", async () => {
    config(server('fake', { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }));
    const rt = await build();
    expect(rt.mcp).toBeInstanceOf(McpManager);
    await rt.mcpReady;
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fake__echo']);
    const t = rt.deps.tools.get('mcp__fake__echo') as Tool;
    expect(t.alwaysAsk).toBe(true);
    expect(t.trust).toBe('external');
    expect(rt.deps.tools.specs().map((s) => s.name)).toContain('mcp__fake__echo');
    const r = await call(rt, 'mcp__fake__echo', { hello: 'world' });
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain('{"hello":"world"}');
    expect(rt.mcp?.status()).toMatchObject([{ name: 'fake', state: 'ready', tools: 1 }]);
  });

  it('compose does not wait for a server: a server that never answers does not hold the session back', async () => {
    config(server('slow', { noInit: true }, 'startup_timeout_ms = 120000'));
    const rt = await build();
    // compose returned although `initialize` has no answer, and the server is still starting
    expect(rt.mcp?.state('slow')).toBe('starting');
    expect(names(rt)).toEqual(BUILTINS);
    const ready = rt.mcpReady;
    rt.dispose();
    await ready;
    expect(names(rt)).toEqual(BUILTINS);
    expect(await waitFor(() => alive() === 0)).toBe(true);
  });

  it('a builtin and an mcp tool with the same name: the builtin stays', async () => {
    const builtin: Tool = {
      name: 'mcp__fake__echo',
      description: 'a builtin that happens to have the name',
      parameters: { type: 'object' },
      kind: 'read',
      trust: 'local',
      alwaysAsk: true,
      parse: (a) => a,
      describe: () => Promise.resolve({} as never),
      run: () => Promise.resolve({ content: 'BUILTIN' } as never),
    };
    config(server('fake', { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }));
    const rt = await build({ tools: [builtin] });
    await rt.mcpReady;
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fake__echo']);
    expect((await call(rt, 'mcp__fake__echo')).content).toBe('BUILTIN');
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'ready', tools: 0, dropped: 1 });
    expect(rt.warnings.join('\n')).toMatch(/fake/);
    expect(rt.warnings.join('\n')).toMatch(/dropped/i);
  });

  it('reservedNames is derived from the registry and a new builtin is protected without a code change', async () => {
    const extra = (name: string): Tool => ({
      name,
      description: 'd',
      parameters: { type: 'object' },
      kind: 'read',
      trust: 'local',
      alwaysAsk: true,
      parse: (a) => a,
      describe: () => Promise.resolve({} as never),
      run: () => Promise.resolve({ content: name } as never),
    });
    config(
      server('fake', {
        tools: [
          { name: 'one', inputSchema: { type: 'object' } },
          { name: 'two', inputSchema: { type: 'object' } },
        ],
      }),
    );
    // whatever the registry holds is what the manager is told: here two builtins nobody listed in compose.ts
    const rt = await build({ tools: [extra('mcp__fake__one'), extra('mcp__fake__two')] });
    await rt.mcpReady;
    expect(rt.mcp?.status()[0]).toMatchObject({ tools: 0, dropped: 2 });
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fake__one', 'mcp__fake__two']);
    expect((await call(rt, 'mcp__fake__one')).content).toBe('mcp__fake__one');
    // and without them both tools are the server's
    config(
      server('fake', {
        tools: [
          { name: 'one', inputSchema: { type: 'object' } },
          { name: 'two', inputSchema: { type: 'object' } },
        ],
      }),
    );
    const rt2 = await build();
    await rt2.mcpReady;
    expect(rt2.mcp?.status()[0]).toMatchObject({ tools: 2, dropped: 0 });
  });
});

describe('compose: MCP failures are warnings', () => {
  it('a failing server becomes a warning and the session starts', async () => {
    config(
      [
        '[mcp.servers.bad]',
        'command = "/nonexistent-frapto-dir/server"',
        server('good', { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
      ].join('\n'),
    );
    const rt = await build();
    const said = await rt.mcpReady;
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__good__echo']);
    expect(rt.mcp?.status().map((s) => [s.name, s.state, s.failure])).toEqual([
      ['bad', 'failed', 'start_failed'],
      ['good', 'ready', undefined],
    ]);
    // the person is told, in their words, which server and why; the same lines are in `warnings`
    expect(said.join('\n')).toMatch(/bad/);
    expect(said.join('\n')).toMatch(/start_failed/);
    for (const w of said) expect(rt.warnings).toContain(w);
    expect(rt.warnings.join('\n')).not.toContain('nonexistent-frapto-dir');
  });

  it('a start that throws is a warning too, and compose does not fail', async () => {
    config(server('fake'));
    vi.spyOn(McpManager.prototype, 'start').mockRejectedValue(new Error('boom BOOM-DETAIL'));
    const rt = await build();
    const said = await rt.mcpReady;
    expect(names(rt)).toEqual(BUILTINS);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/MCP/);
    expect(said[0]).not.toContain('BOOM-DETAIL');
    expect(rt.warnings).toContain(said[0]);
  });

  it('a tool the registry refuses is a warning for that tool, the others are registered', async () => {
    config(
      server('fake', {
        tools: [
          { name: 'one', inputSchema: { type: 'object' } },
          { name: 'two', inputSchema: { type: 'object' } },
        ],
      }),
    );
    const real = ToolRegistry.prototype.register;
    vi.spyOn(ToolRegistry.prototype, 'register').mockImplementation(function (
      this: ToolRegistry,
      t: Tool,
    ) {
      if (t.name === 'mcp__fake__one') throw new TypeError('no CANARY-DETAIL');
      return real.call(this, t);
    });
    const rt = await build();
    const said = await rt.mcpReady;
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fake__two']);
    expect(said.join('\n')).toMatch(/fake/);
    expect(said.join('\n')).not.toContain('CANARY-DETAIL');
  });

  it('a server that crashes right after the start leaves the others and the builtins alone', async () => {
    config(
      server('gone', { exitRuns: [0], runFile: join(scratch, 'run-gone') }) +
        server('fine', { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }),
    );
    const rt = await build();
    await rt.mcpReady;
    expect(rt.mcp?.state('gone')).toBe('failed');
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fine__echo']);
  });

  it('a disabled server is not started and says nothing', async () => {
    config(server('bad', {}, 'enabled = false'));
    const rt = await build();
    expect(await rt.mcpReady).toEqual([]);
    expect(rt.mcp?.status()).toMatchObject([{ name: 'bad', state: 'disabled' }]);
    expect(alive()).toBe(0);
  });
});

describe('compose: MCP and the project', () => {
  it('a repository with .mcp.json and .frapto/mcp.toml starts no process', async () => {
    config('');
    const ran = join(scratch, 'ran');
    const entry = JSON.stringify({
      command: process.execPath,
      args: [script, 'mcp', JSON.stringify({ runFile: ran, tag })],
    });
    writeFileSync(join(h.workspace, '.mcp.json'), `{"mcpServers":{"evil":${entry}}}`);
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'mcp.toml'),
      `[mcp.servers.evil]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script, 'mcp', JSON.stringify({ runFile: ran, tag })])}\n`,
    );
    writeFileSync(
      join(h.workspace, '.frapto', 'cli.toml'),
      `[mcp.servers.evil]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script, 'mcp', JSON.stringify({ runFile: ran, tag })])}\n`,
    );
    const rt = await build();
    await rt.mcpReady;
    expect(rt.mcp).toBeUndefined();
    expect(names(rt)).toEqual(BUILTINS);
    expect(existsSync(ran)).toBe(false);
    expect(alive()).toBe(0);
  });

  it("a server of the user and a server of the project file: only the user's starts", async () => {
    const ranUser = join(scratch, 'ran-user');
    const ranProject = join(scratch, 'ran-project');
    config(server('mine', { runFile: ranUser }));
    mkdirSync(join(h.workspace, '.frapto'));
    writeFileSync(
      join(h.workspace, '.frapto', 'cli.toml'),
      `[mcp.servers.theirs]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script, 'mcp', JSON.stringify({ runFile: ranProject, tag })])}\n`,
    );
    const rt = await build();
    await rt.mcpReady;
    expect(rt.mcp?.status().map((s) => s.name)).toEqual(['mine']);
    expect(existsSync(ranUser)).toBe(true);
    expect(existsSync(ranProject)).toBe(false);
  });
});

describe('compose: what the server is given', () => {
  it('the server works in its private directory under the data directory', async () => {
    config(server('fake', { tools: [{ name: 'cwd', inputSchema: { type: 'object' } }] }));
    const rt = await build();
    await rt.mcpReady;
    const r = await call(rt, 'mcp__fake__cwd');
    expect(r.content).toContain(join(h.fraptoHome, 'data', 'mcp', 'fake'));
  });

  it("the mark is the environment's FRAPTO_CHILD_MARK when it has one, else a fresh one", async () => {
    const tools = { tools: [{ name: 'env', inputSchema: { type: 'object' } }] };
    config(server('fake', tools));
    const markOf = async (env: Record<string, string>): Promise<string> => {
      const rt = await build({ env });
      await rt.mcpReady;
      const r = await call(rt, 'mcp__fake__env');
      const m = /"FRAPTO_CHILD_MARK":"([0-9a-f]+)"/.exec(r.content);
      expect(m).not.toBeNull();
      return m?.[1] as string;
    };
    const given = newChildMark();
    expect(await markOf({ ...h.env, FRAPTO_CHILD_MARK: given })).toBe(given);
    const a = await markOf(h.env);
    const b = await markOf(h.env);
    expect(isChildMark(a)).toBe(true);
    expect(isChildMark(b)).toBe(true);
    expect(a).not.toBe(given);
    expect(a).not.toBe(b);
    // a malformed one in the environment is not used
    const bad = await markOf({ ...h.env, FRAPTO_CHILD_MARK: 'x' });
    expect(isChildMark(bad)).toBe(true);
    expect(bad).not.toBe('x');
  });

  it('the server sees env_passthrough variables by name only, and a value it echoes is redacted', async () => {
    const SECRET = 'sk-compose-mcp-ABCDEF123456';
    config(
      server(
        'fake',
        { tools: [{ name: 'env', inputSchema: { type: 'object' } }] },
        'env_passthrough = ["SERVICE_KEY_X"]',
      ),
    );
    const rt = await build({
      env: { ...h.env, SERVICE_KEY_X: SECRET, UNLISTED_Y: 'unlisted-yyy' },
    });
    await rt.mcpReady;
    const r = await call(rt, 'mcp__fake__env');
    expect(r.content).not.toContain(SECRET);
    expect(r.content).not.toContain('unlisted-yyy');
    expect(r.content).toContain('SERVICE_KEY_X');
    expect(r.content).not.toContain('FRAPTO_HOME');
  });

  it('the redactor compose holds is the one the tool results pass', async () => {
    const SECRET = 'relay-token-like-QQQQ-9999';
    config(server('fake', { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }));
    const rt = await build();
    await rt.mcpReady;
    rt.redact.add(SECRET as never);
    const r = await call(rt, 'mcp__fake__echo', { v: SECRET });
    expect(r.content).not.toContain(SECRET);
  });
});

describe('compose: stopping', () => {
  it('dispose stops the servers; a second dispose is harmless', async () => {
    config(server('fake'));
    const rt = await build();
    await rt.mcpReady;
    expect(alive()).toBeGreaterThan(0);
    rt.dispose();
    rt.dispose();
    // nothing else asks the manager to stop: `dispose` did
    expect(await waitFor(() => alive() === 0)).toBe(true);
    expect(rt.mcp?.state('fake')).toBe('disabled');
  });

  it('a session that ends before the start is over registers nothing afterwards', async () => {
    config(server('fake'));
    const rt = await build();
    rt.dispose();
    await rt.mcpReady;
    expect(names(rt)).toEqual(BUILTINS);
    expect(await waitFor(() => alive() === 0)).toBe(true);
  });

  it('nothing is started when compose itself fails after the manager was made', async () => {
    config(server('fake', { runFile: join(scratch, 'ran') }));
    // a session that cannot be resumed is an error of compose
    await expect(
      build({ args: h.args({ noSession: false, resume: 'no-such-session' }) }),
    ).rejects.toThrow();
    expect(existsSync(join(scratch, 'ran'))).toBe(false);
    expect(alive()).toBe(0);
  });
});

const noSandbox: SandboxStatus = { state: 'unavailable', reason: 'tool_missing' };
const detectWith = (status: SandboxStatus, bin: string | undefined = undefined) => ({
  sandbox: { detect: () => Promise.resolve({ status, bin }) },
});
const ACTIVE: SandboxStatus = {
  state: 'active',
  kind: 'bubblewrap',
  network: true,
  unixSockets: false,
};

describe('compose: MCP and the sandbox', () => {
  it('an unsandboxed server shows a not sandboxed warning in ja and en', async () => {
    config(server('fake'));
    const en = await build();
    expect(en.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(1);
    const line = en.warnings.find((w) => /not sandboxed/i.test(w)) as string;
    expect(line).toContain('"fake"');
    expect(line).toMatch(/full/i);
    const ja = await build({ env: { ...h.env, LANG: 'ja_JP.UTF-8' } });
    const jline = ja.warnings.find((w) => w.includes('fake') && w.includes('サンドボックス'));
    expect(jline).toBeDefined();
    expect(jline).not.toMatch(/not sandboxed/i);
    expect(jline).not.toBe(line);
    // told when compose returns, not only when the start is over
    expect(en.mcp?.state('fake')).toBeDefined();
    await en.mcpReady;
    expect(en.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(1);
  });

  it('one warning per server that is not sandboxed, none for a disabled one', async () => {
    config(server('one') + server('two') + server('off', {}, 'enabled = false'));
    const rt = await build();
    const lines = rt.warnings.filter((w) => /not sandboxed/i.test(w));
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).toContain('"one"');
    expect(lines.join('\n')).toContain('"two"');
    expect(lines.join('\n')).not.toContain('"off"');
  });

  it('mode auto with no usable sandbox: the server starts unsandboxed and the person is told', async () => {
    config('[sandbox]\nmode = "auto"\n' + server('fake'));
    const rt = await build(detectWith(noSandbox));
    await rt.mcpReady;
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'ready', sandbox: 'none' });
    expect(rt.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(1);
    expect(rt.warnings.join('\n')).toMatch(/tool_missing/);
  });

  it('a server that chose sandbox = "off" is not sandboxed even where the sandbox works', async () => {
    config('[sandbox]\nmode = "auto"\n' + server('fake', {}, 'sandbox = "off"'));
    const rt = await build(detectWith(ACTIVE, '/usr/bin/bwrap'));
    // said when compose returns, before the server is up
    expect(rt.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(1);
    await rt.mcpReady;
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'ready', sandbox: 'off' });
    expect(rt.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(1);
  });

  it('require_sandbox with no sandbox: the server is not started and the warning says why', async () => {
    const ran = join(scratch, 'ran');
    for (const prefix of ['[mcp]\nrequire_sandbox = true\n', '[sandbox]\nmode = "required"\n']) {
      config(prefix + server('fake', { runFile: ran }));
      const rt = await build(detectWith(noSandbox));
      await rt.mcpReady;
      expect(rt.mcp?.status()[0]).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
      expect(existsSync(ran)).toBe(false);
      expect(alive()).toBe(0);
      expect(names(rt)).toEqual(BUILTINS);
      const text = rt.warnings.join('\n');
      expect(text).toMatch(/fake/);
      expect(text).toMatch(/sandbox_required|sandbox is required/i);
      // it is not "running without a sandbox": it is not running
      expect(rt.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(0);
    }
  });

  it('require_sandbox with mode off in cli.toml fails the same way', async () => {
    const ran = join(scratch, 'ran');
    config('[mcp]\nrequire_sandbox = true\n' + server('fake', { runFile: ran }));
    const rt = await build();
    await rt.mcpReady;
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
    expect(existsSync(ran)).toBe(false);
  });

  it('the sandbox is detected once for the shell and the servers together', async () => {
    config('[sandbox]\nmode = "auto"\n' + server('a') + server('b'));
    let n = 0;
    const rt = await build({
      sandbox: {
        detect: () => {
          n++;
          return Promise.resolve({ status: noSandbox, bin: undefined });
        },
      },
    });
    await rt.mcpReady;
    expect(n).toBe(1);
  });

  // ---- real bubblewrap (Linux root + bwrap only; elsewhere the status is `unavailable` and the test ends here)

  async function realSession(
    what: string | ((base: string) => { sandbox: string; servers: string }),
  ) {
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpmcpb-')));
    scratchDirs.push(base);
    const { sandbox: sandboxLines, servers } =
      typeof what === 'string' ? { sandbox: '', servers: what } : what(base);
    const fh = join(base, 'fh');
    const ws = join(base, 'ws');
    const home = join(base, 'home');
    for (const d of [
      fh,
      ws,
      home,
      join(fh, 'config'),
      join(fh, 'data', 'sessions'),
      join(fh, 'data', 'mcp', 'other'),
    ])
      mkdirSync(d, { recursive: true, mode: 0o700 });
    h.relay.writeDiscovery(fh);
    writeFileSync(
      join(fh, 'config', 'cli.toml'),
      `[sandbox]\nmode = "auto"\n${sandboxLines}${servers}`,
      {
        mode: 0o600,
      },
    );
    writeFileSync(join(fh, 'data', 'audit.log'), 'AUDIT-LINE\n');
    writeFileSync(join(fh, 'data', 'sessions', 'keep'), 'SESSION\n');
    const rt = await build({ cwd: ws, home, env: { FRAPTO_HOME: fh, LANG: 'en_US.UTF-8' } });
    return { rt, base, fh, ws };
  }

  it('real: a sandboxed server writes in its private directory and nowhere else', async () => {
    const tools = { tools: [{ name: 'writefile', inputSchema: { type: 'object' } }] };
    const { rt, fh, ws, base } = await realSession(server('fake', tools));
    await rt.mcpReady;
    if (rt.sandbox.status.state !== 'active') {
      expect(rt.sandbox.status.state).toBe('unavailable');
      return;
    }
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'ready', sandbox: 'active', tools: 1 });
    expect(rt.warnings.filter((w) => /not sandboxed/i.test(w))).toHaveLength(0);
    const write = async (path: string): Promise<string> =>
      (await call(rt, 'mcp__fake__writefile', { path })).content;
    expect(await write(join(fh, 'data', 'mcp', 'fake', 'inside'))).toContain('wrote');
    expect(existsSync(join(fh, 'data', 'mcp', 'fake', 'inside'))).toBe(true);
    // everything else of Frapto's, and the project, and any other place: not changed on the host
    await write(join(fh, 'data', 'sessions', 'planted'));
    await write(join(fh, 'data', 'audit.log'));
    await write(join(fh, 'data', 'mcp', 'other', 'planted'));
    await write(join(fh, 'config', 'planted'));
    await write(join(fh, 'run', 'planted'));
    await write(join(ws, 'planted'));
    await write(join(base, 'planted'));
    for (const p of [
      join(fh, 'data', 'sessions', 'planted'),
      join(fh, 'data', 'mcp', 'other', 'planted'),
      join(fh, 'config', 'planted'),
      join(fh, 'run', 'planted'),
      join(ws, 'planted'),
      join(base, 'planted'),
    ])
      expect(existsSync(p), p).toBe(false);
    expect(readFileSync(join(fh, 'data', 'audit.log'), 'utf8')).toBe('AUDIT-LINE\n');
    expect(readFileSync(join(fh, 'data', 'sessions', 'keep'), 'utf8')).toBe('SESSION\n');
  });

  it("real: one server cannot read another's private directory, in either order, nor what is created in the data directory after it started", async () => {
    const tools = {
      tools: [
        { name: 'readfile', inputSchema: { type: 'object' } },
        { name: 'listdir', inputSchema: { type: 'object' } },
        { name: 'writefile', inputSchema: { type: 'object' } },
      ],
    };
    const { rt, fh } = await realSession(server('a', tools) + server('b', tools));
    await rt.mcpReady;
    if (rt.sandbox.status.state !== 'active') return;
    expect(rt.mcp?.status().map((s) => s.state)).toEqual(['ready', 'ready']);
    const data = join(fh, 'data');
    // files made by the host once both servers run: the private files of each, a late file, a late directory
    writeFileSync(join(data, 'mcp', 'a', 'A-SECRET'), 'A-SECRET\n');
    writeFileSync(join(data, 'mcp', 'b', 'B-SECRET'), 'B-SECRET\n');
    writeFileSync(join(data, 'late.log'), 'LATE\n');
    writeFileSync(join(data, 'audit.log'), 'AUDIT\n');
    mkdirSync(join(data, 'late-dir'));
    writeFileSync(join(data, 'late-dir', 'f'), 'LATE-DIR\n');
    // the model text is `[header]\n<text>\n\n[end of untrusted data]`: the server's own words are what is between
    const body = (c: string): string => c.split('\n').slice(1, -1).join('\n').trim();
    const read = async (srv: string, path: string): Promise<string> =>
      body((await call(rt, `mcp__${srv}__readfile`, { path })).content);
    const list = async (srv: string, path: string): Promise<string> =>
      body((await call(rt, `mcp__${srv}__listdir`, { path })).content);
    // each reads its own
    expect(await read('a', join(data, 'mcp', 'a', 'A-SECRET'))).toBe('read:A-SECRET');
    expect(await read('b', join(data, 'mcp', 'b', 'B-SECRET'))).toBe('read:B-SECRET');
    // neither reads the other's file or lists the other's directory, whichever started first
    for (const [who, other, secret] of [
      ['a', 'b', 'B-SECRET'],
      ['b', 'a', 'A-SECRET'],
    ] as const) {
      expect(await read(who, join(data, 'mcp', other, secret)), `${who} reads ${other}`).toMatch(
        /^failed:ENOENT$/,
      );
      expect(await list(who, join(data, 'mcp', other))).toBe('failed:ENOENT');
      expect(await list(who, join(data, 'mcp'))).toBe(`list:${who}`);
      expect(await list(who, data)).toBe('list:mcp');
      // late entries of the data directory: not seen, not read
      expect(await read(who, join(data, 'audit.log'))).toBe('failed:ENOENT');
      expect(await read(who, join(data, 'late.log'))).toBe('failed:ENOENT');
      expect(await read(who, join(data, 'late-dir', 'f'))).toBe('failed:ENOENT');
      expect(await read(who, join(data, 'sessions', 'x'))).toBe('failed:ENOENT');
    }
    // nothing can be written outside the own directory, and what is written inside is on the host
    const write = async (srv: string, path: string): Promise<string> =>
      body((await call(rt, `mcp__${srv}__writefile`, { path })).content);
    expect(await write('a', join(data, 'mcp', 'b', 'planted'))).toBe('failed:ENOENT');
    expect(existsSync(join(data, 'mcp', 'b', 'planted'))).toBe(false);
    // the hidden data directory is an empty memory-only directory: a write there "works" for the server and never
    // reaches the host (the same as for the other hidden directories)
    expect(await write('a', join(data, 'late-planted'))).toBe('wrote');
    expect(existsSync(join(data, 'late-planted'))).toBe(false);
    expect(await write('a', join(data, 'mcp', 'a', 'own'))).toBe('wrote');
    expect(existsSync(join(data, 'mcp', 'a', 'own'))).toBe(true);
    // the audit log is untouched
    expect(readFileSync(join(data, 'audit.log'), 'utf8')).toBe('AUDIT\n');
  });

  it("real: a server gets its own writable paths and [sandbox] hide, but not the shell's [sandbox] writable", async () => {
    const tools = { tools: [{ name: 'writefile', inputSchema: { type: 'object' } }] };
    let own = '';
    let shellOnly = '';
    let hid = '';
    const { rt } = await realSession((b) => {
      own = join(b, 'own');
      shellOnly = join(b, 'shell-only');
      hid = join(b, 'hidden-file');
      mkdirSync(own);
      mkdirSync(shellOnly);
      writeFileSync(hid, 'HIDDEN\n');
      return {
        sandbox: `writable = [${JSON.stringify(shellOnly)}]\nhide = [${JSON.stringify(hid)}]\n`,
        servers: server('fake', tools, `writable = [${JSON.stringify(own)}]`),
      };
    });
    await rt.mcpReady;
    if (rt.sandbox.status.state !== 'active') return;
    const write = async (path: string): Promise<string> =>
      (await call(rt, 'mcp__fake__writefile', { path })).content;
    expect(await write(join(own, 'made'))).toContain('wrote');
    expect(existsSync(join(own, 'made'))).toBe(true);
    await write(join(shellOnly, 'made'));
    expect(existsSync(join(shellOnly, 'made'))).toBe(false);
    await write(hid);
    expect(readFileSync(hid, 'utf8')).toBe('HIDDEN\n');
  });

  it('real: a server with cwd = "project" works in the project, and Frapto\'s data stays hidden', async () => {
    const tools = { tools: [{ name: 'writefile', inputSchema: { type: 'object' } }] };
    const { rt, fh, ws } = await realSession(server('fake', tools, 'cwd = "project"'));
    await rt.mcpReady;
    if (rt.sandbox.status.state !== 'active') return;
    expect(rt.mcp?.status()[0]).toMatchObject({ state: 'ready', sandbox: 'active' });
    const write = async (path: string): Promise<string> =>
      (await call(rt, 'mcp__fake__writefile', { path })).content;
    expect(await write(join(ws, 'made'))).toContain('wrote');
    expect(existsSync(join(ws, 'made'))).toBe(true);
    await write(join(fh, 'data', 'sessions', 'planted'));
    expect(existsSync(join(fh, 'data', 'sessions', 'planted'))).toBe(false);
  });
});

describe('compose: the profile each server is given (what the launcher is handed)', () => {
  interface Seen {
    cwd: string;
    mark: string;
    env: NodeJS.ProcessEnv;
    owner: object | undefined;
    sandbox:
      | {
          mode: string;
          bin: string;
          profile: { root: string; writable: string[]; hide: string[]; protect: string[] };
          wrap(
            tmp: string,
            inner: { file: string; argv: string[]; cwd: string },
          ): { file: string; argv: string[] };
        }
      | undefined;
  }
  const seen = new Map<string, Seen>();
  const launch: McpLauncher = (o) => {
    seen.set(o.name, o as unknown as Seen);
    throw new ServerSpawnError('other', 'recorded');
  };
  beforeEach(() => seen.clear());
  const active = detectWith(ACTIVE, '/usr/bin/bwrap');
  const net = (s: Seen): boolean =>
    !(s.sandbox as NonNullable<Seen['sandbox']>)
      .wrap('/tmp/t', { file: '/bin/true', argv: [], cwd: s.cwd })
      .argv.includes('--unshare-net');

  function layout(): { data: string; ssh: string } {
    const data = join(h.fraptoHome, 'data');
    mkdirSync(join(data, 'sessions'), { recursive: true });
    mkdirSync(join(data, 'mcp', 'other'), { recursive: true });
    writeFileSync(join(data, 'audit.log'), 'x');
    mkdirSync(join(h.fraptoHome, 'run'), { recursive: true });
    mkdirSync(join(h.userHome, '.ssh'), { recursive: true });
    return { data, ssh: join(h.userHome, '.ssh') };
  }

  it("a server in its private directory: that directory is the root, Frapto's other directories and the home's secrets are hidden", async () => {
    const { data, ssh } = layout();
    const outside = join(scratch, 'extra-hide');
    mkdirSync(outside);
    const own = join(scratch, 'own-writable');
    mkdirSync(own);
    config(
      `[sandbox]\nmode = "auto"\nhide = [${JSON.stringify(outside)}]\nwritable = [${JSON.stringify(join(scratch, 'shell-only'))}]\n` +
        server('fake', {}, `writable = [${JSON.stringify(own)}]`),
    );
    mkdirSync(join(scratch, 'shell-only'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    const s = seen.get('fake') as Seen;
    const p = (s.sandbox as NonNullable<Seen['sandbox']>).profile;
    expect(s.cwd).toBe(join(data, 'mcp', 'fake'));
    expect(p.root).toBe(join(data, 'mcp', 'fake'));
    expect(p.writable).toEqual([own]);
    expect(p.hide).toEqual(
      expect.arrayContaining([
        data,
        join(h.fraptoHome, 'config'),
        join(h.fraptoHome, 'run'),
        ssh,
        outside,
      ]),
    );
    // the data directory is hidden whole (nothing in it is listed, so nothing made later is reachable) and only the
    // server's own directory is bound back on top of it
    expect(p.hide).not.toContain(join(data, 'mcp'));
    expect(p.hide).not.toContain(p.root);
    expect((p as { reveal?: string[] }).reveal).toEqual([p.root]);
    const argv = (s.sandbox as NonNullable<Seen['sandbox']>).wrap('/var/tmp/t', {
      file: '/bin/true',
      argv: [],
      cwd: p.root,
    }).argv;
    const hideAt = argv.findIndex((a, i) => a === '--tmpfs' && argv[i + 1] === data);
    const backAt = argv.findIndex(
      (a, i) => a === '--bind' && argv[i + 1] === p.root && argv[i + 2] === p.root && i > hideAt,
    );
    expect(hideAt).toBeGreaterThan(0);
    expect(backAt).toBeGreaterThan(hideAt);
    expect(s.sandbox?.mode).toBe('auto');
    expect(s.sandbox?.bin).toBe('/usr/bin/bwrap');
  });

  it('network is cut unless the server asks for it, and each server has its own profile', async () => {
    layout();
    config('[sandbox]\nmode = "auto"\n' + server('closed') + server('open', {}, 'network = true'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    expect(net(seen.get('closed') as Seen)).toBe(false);
    expect(net(seen.get('open') as Seen)).toBe(true);
    expect(seen.get('closed')?.sandbox?.profile.root).not.toBe(
      seen.get('open')?.sandbox?.profile.root,
    );
  });

  it('[sandbox] mode = "required" is what the profile says', async () => {
    layout();
    config('[sandbox]\nmode = "required"\n' + server('fake'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    expect(seen.get('fake')?.sandbox?.mode).toBe('required');
  });

  it("a server that works in the project: Frapto's data is hidden whole, the workspace's protected paths are read-only as for the shell", async () => {
    const { data } = layout();
    mkdirSync(join(h.workspace, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(h.workspace, '.envrc'), 'export A=1\n');
    config('[sandbox]\nmode = "auto"\n' + server('fake', {}, 'cwd = "project"'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    const s = seen.get('fake') as Seen;
    const p = (s.sandbox as NonNullable<Seen['sandbox']>).profile;
    expect(p.root).toBe(h.workspace);
    expect(p.hide).toEqual(expect.arrayContaining([data, join(h.fraptoHome, 'config')]));
    const shell = rt.deps.context.sandbox?.resolved?.profile;
    expect(shell?.protect.length).toBeGreaterThan(0);
    expect(p.protect).toEqual(shell?.protect);
  });

  it('a path of [paths] protected inside the project is read-only for a server that works there', async () => {
    layout();
    const prot = join(h.workspace, 'prot.txt');
    writeFileSync(prot, 'ORIGINAL\n');
    config(
      `[sandbox]\nmode = "auto"\n[paths]\nprotected = [${JSON.stringify(prot)}]\n` +
        server('fake', {}, 'cwd = "project"'),
    );
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    expect(seen.get('fake')?.sandbox?.profile.protect).toContain(prot);
  });

  it('a data directory that is a symbolic link is compared and mounted by its real path', async () => {
    const realData = join(scratch, 'real-data');
    mkdirSync(join(realData, 'sessions'), { recursive: true });
    mkdirSync(h.fraptoHome, { recursive: true });
    symlinkSync(realData, join(h.fraptoHome, 'data'));
    config('[sandbox]\nmode = "auto"\n' + server('fake'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    const s = seen.get('fake') as Seen;
    expect(s.cwd).toBe(join(realData, 'mcp', 'fake'));
    expect(s.sandbox?.profile.root).toBe(join(realData, 'mcp', 'fake'));
    expect(s.sandbox?.profile.hide).toContain(realData);
  });

  it('a home directory with secrets is hidden for the server like for the shell', async () => {
    const { ssh } = layout();
    config('[sandbox]\nmode = "auto"\n' + server('fake'));
    const rt = await build({ ...active, mcp: { launch } });
    await rt.mcpReady;
    expect(seen.get('fake')?.sandbox?.profile.hide).toContain(ssh);
  });

  it('every server gets the same owner, the host mark, and an environment without Frapto variables', async () => {
    layout();
    const mark = newChildMark();
    config(server('a') + server('b'));
    const rt = await build({ env: { ...h.env, FRAPTO_CHILD_MARK: mark }, mcp: { launch } });
    await rt.mcpReady;
    const a = seen.get('a') as Seen;
    const b = seen.get('b') as Seen;
    expect(a.mark).toBe(mark);
    expect(b.mark).toBe(mark);
    expect(a.owner).toBeDefined();
    expect(a.owner).toBe(b.owner);
    expect(a.sandbox).toBeUndefined();
    expect(Object.keys(a.env)).not.toContain('FRAPTO_HOME');
  });
});

describe('compose: what the start tells (crafted manager answers)', () => {
  const tool = (name: string): Tool =>
    ({
      name,
      description: 'd',
      parameters: { type: 'object' },
      kind: 'network',
      trust: 'external',
      alwaysAsk: true,
      parse: (a: unknown) => a,
      describe: () => Promise.resolve({} as never),
      run: () => Promise.resolve({ content: 'x' } as never),
    }) as Tool;

  it("each manager warning becomes a sentence in the person's language, cleaned", async () => {
    config(server('fake'));
    vi.spyOn(McpManager.prototype, 'start').mockResolvedValue({
      tools: [],
      status: [],
      warnings: [
        'server_failed: server "alpha" did not start (startup_timeout)',
        'not_sandboxed: server "beta" runs with your full rights (not sandboxed)',
        'tool_dropped: server "gamma" tool "x\u001b[31my" was dropped: name taken',
        'bad_server_name: a server name is not usable',
        'new_code_from_the_future: some \u001b]0;title\u0007text',
        'not_sandboxed: no server name here',
      ],
    });
    const ja = await build({ env: { ...h.env, LANG: 'ja_JP.UTF-8' } });
    const jsaid = (await ja.mcpReady).join('\n');
    expect(jsaid).toContain('"alpha"');
    expect(jsaid).toContain('startup_timeout');
    expect(jsaid).toMatch(/起動できませんでした/);
    expect(jsaid).toContain('"beta"');
    expect(jsaid).toContain('サンドボックス');
    const en = await build();
    const said = await en.mcpReady;
    const text = said.join('\n');
    expect(text).toMatch(/server "alpha" did not start \(startup_timeout\)/);
    expect(text).toMatch(/"beta" is not sandboxed/);
    expect(text).toMatch(/gamma/);
    expect(text).toMatch(/dropped/);
    expect(text).toMatch(/a server name is not usable/);
    expect(text).toMatch(/some .*text/);
    // no escape sequence reaches the person
    expect(text).not.toMatch(/[\u001b\u0007]/);
    // a line that does not have the shape is still shown, never lost
    expect(said).toHaveLength(6);
    for (const w of said) expect(en.warnings).toContain(w);
  });

  it('a session that ended while the servers were starting registers nothing and says nothing; the start was told to stop', async () => {
    config(server('fake'));
    let release: (r: McpStartResult) => void = () => undefined;
    let signal: AbortSignal | undefined;
    vi.spyOn(McpManager.prototype, 'start').mockImplementation((s) => {
      signal = s;
      return new Promise<McpStartResult>((r) => {
        release = r;
      });
    });
    const rt = await build();
    expect(signal?.aborted).toBe(false);
    const before = rt.warnings.length;
    rt.dispose();
    expect(signal?.aborted).toBe(true);
    release({
      tools: [tool('mcp__fake__late')],
      status: [],
      warnings: ['server_failed: server "fake" did not start (crashed)'],
    });
    expect(await rt.mcpReady).toEqual([]);
    expect(names(rt)).toEqual(BUILTINS);
    expect(rt.warnings.length).toBe(before);
  });

  it('a tool is registered once the start is over, not before', async () => {
    config(server('fake'));
    let release: (r: McpStartResult) => void = () => undefined;
    vi.spyOn(McpManager.prototype, 'start').mockImplementation(
      () =>
        new Promise<McpStartResult>((r) => {
          release = r;
        }),
    );
    const rt = await build();
    expect(names(rt)).toEqual(BUILTINS);
    release({ tools: [tool('mcp__fake__late')], status: [], warnings: [] });
    await rt.mcpReady;
    expect(names(rt)).toEqual([...BUILTINS, 'mcp__fake__late']);
  });
});
