// SPDX-License-Identifier: Apache-2.0
//
// McpManager over REAL server processes (the fake MCP server of fakeServer.ts) and, where it works here, the real
// bubblewrap. Linux only. No assert depends on how long anything takes: every wait is for an event (an answer, an
// exit) or polls a state with a generous bound. The in-memory cases are manager.test.ts.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRedactor } from '../redact.js';
import { newChildMark, sweepOrphans } from '../shell/marker.js';
import {
  detectSandboxPinned,
  findSandboxTool,
  resolveSandbox,
  selfTest,
} from '../shell/sandbox.js';
import { killActiveServerGroups, spawnServer } from '../shell/serverProcess.js';
import { killAllWith, processesWith, waitFor } from '../shell/testsupport.js';
import type { SandboxStatus, Tool, ToolContext } from '../types.js';
import { writeFakeServer } from './fakeServer.js';
import { McpManager, type McpManagerOptions, type McpServerSpec } from './manager.js';
import { MCP_FLOOD_MAX_LINES } from './limits.js';

const d = describe.skipIf(process.platform !== 'linux');

// /var/tmp, not /tmp: the sandbox puts a tmpfs on /tmp
let base: string;
let script: string;
let seq = 0;
const managers: McpManager[] = [];
const marks: string[] = [];
const markOf = new Map<McpManager, string>();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-mcpmgrp-')));
  script = writeFakeServer(join(base, 'bin'));
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  killActiveServerGroups();
  for (const k of marks.splice(0)) killAllWith(k);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const ctx = (): ToolContext => ({ signal: new AbortController().signal }) as unknown as ToolContext;

interface Case {
  dataDir: string;
  projectRoot: string;
  tag: string;
}
function fresh(): Case {
  seq++;
  const root = join(base, `c${seq}`);
  const dataDir = join(root, 'data');
  const projectRoot = join(root, 'project');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { recursive: true });
  return {
    dataDir: realpathSync(dataDir),
    projectRoot: realpathSync(projectRoot),
    tag: `frapto-mcpmgrp-${process.pid}-${seq}`,
  };
}

function server(
  c: Case,
  name: string,
  cfg: object = {},
  over: Partial<McpServerSpec> = {},
): McpServerSpec {
  return {
    name,
    command: process.execPath,
    args: [script, 'mcp', JSON.stringify({ ...cfg, tag: c.tag })],
    env: {},
    envPassthrough: [],
    cwd: 'private',
    enabled: true,
    timeoutMs: 30_000,
    startupTimeoutMs: 30_000,
    maxResultBytes: 262_144,
    sandbox: 'inherit',
    network: false,
    writable: [],
    ...over,
  };
}

function manager(
  c: Case,
  servers: McpServerSpec[],
  over: Partial<McpManagerOptions> = {},
): McpManager {
  const mark = newChildMark();
  marks.push(mark);
  marks.push(c.tag);
  const m: McpManager = new McpManager({
    servers,
    requireSandbox: false,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/home/someone' },
    dataDir: c.dataDir,
    projectRoot: c.projectRoot,
    sandbox: { status: { state: 'off' }, config: { mode: 'off' }, resolve: () => undefined },
    mark,
    owner: {},
    redact: createRedactor([]),
    reservedNames: new Set(),
    stopTimings: { graceMs: 50, termMs: 50 },
    ...over,
  });
  managers.push(m);
  markOf.set(m, mark);
  return m;
}
const go = (m: McpManager) => m.start(new AbortController().signal);
const toolOf = (tools: Tool[], name: string): Tool => {
  const t = tools.find((x) => x.name === name);
  if (t === undefined) throw new Error(`no tool ${name}`);
  return t;
};
/** What the server said, without the header the host puts on a result. */
const said = (o: { content: string }): string =>
  o.content.replace(/^\[MCP server [^\n]*\n/, '').replace(/\n\[end of untrusted data\]$/, '');
const alive = (tag: string): number => processesWith(tag).length;
const stateOf = (m: McpManager, name: string): string | undefined =>
  m.status().find((s) => s.name === name)?.state;

d('McpManager over real processes', () => {
  it('starts a server, lists its tool, calls it, and stop leaves no process', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'a')]);
    const r = await go(m);
    expect(r.status[0]).toMatchObject({
      name: 'a',
      state: 'ready',
      tools: 1,
      sandbox: 'off',
      cwd: 'private',
    });
    expect(r.warnings.some((w) => w.startsWith('not_sandboxed:'))).toBe(true);
    const out = await toolOf(r.tools, 'mcp__a__echo').run({ x: 1 }, ctx());
    expect(out.content).toContain('{"x":1}');
    expect(alive(c.tag)).toBeGreaterThan(0);
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it('a server that crashes mid-call fails the call, is reconnecting and the process is gone', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'a', { tools: [{ name: 'crash', inputSchema: { type: 'object' } }] }),
      server(c, 'b'),
    ]);
    const r = await go(m);
    const out = await toolOf(r.tools, 'mcp__a__crash').run({}, ctx());
    expect(out).toMatchObject({ isError: true, content: 'server connection closed' });
    expect(await waitFor(() => stateOf(m, 'a') === 'idle')).toBe(true);
    expect(m.status().find((s) => s.name === 'a')?.failure).toBeUndefined();
    expect(m.status().find((s) => s.name === 'b')?.state).toBe('ready');
    const ok = await toolOf(r.tools, 'mcp__b__echo').run({}, ctx());
    expect(ok.isError).toBeFalsy();
  });

  it('a server that ignores stdin EOF is terminated and then killed', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'stubborn', { ignoreEof: true, ignoreTerm: true })]);
    await go(m);
    expect(alive(c.tag)).toBe(1);
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it('a server that ignores stdin EOF but obeys SIGTERM is terminated', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'stubborn', { ignoreEof: true })]);
    await go(m);
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it('a server that leaves a grandchild leaves nothing after stop', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'a', { grandchild: c.tag })]);
    await go(m);
    expect(await waitFor(() => alive(c.tag) >= 2)).toBe(true); // the server and its grandchild
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it("the mark is in the server's environment and sweepOrphans ends it", async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'a', { tools: [{ name: 'env', inputSchema: { type: 'object' } }] }),
    ]);
    const r = await go(m);
    const mark = markOf.get(m) as string;
    const env = JSON.parse(said(await toolOf(r.tools, 'mcp__a__env').run({}, ctx()))) as Record<
      string,
      string
    >;
    expect(env['FRAPTO_CHILD_MARK']).toBe(mark);
    expect(alive(c.tag)).toBe(1);
    const swept = sweepOrphans(mark);
    expect(swept.killed).toHaveLength(1);
    expect(alive(c.tag)).toBe(0);
    // a server that is ended from outside is reconnecting (and nothing restarts until a call needs it)
    expect(await waitFor(() => stateOf(m, 'a') === 'idle')).toBe(true);
    expect(alive(c.tag)).toBe(0);
  });

  it('no process is left after stop even if start was aborted half way', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'a', { noInit: true }),
      server(c, 'b', { noInit: true, ignoreEof: true, ignoreTerm: true }),
      server(c, 'c'),
    ]);
    const ac = new AbortController();
    const p = m.start(ac.signal);
    expect(await waitFor(() => alive(c.tag) >= 3)).toBe(true);
    ac.abort();
    const r = await p;
    expect(r.tools).toEqual([]);
    expect(alive(c.tag)).toBe(0); // the start does not answer before they are gone
    expect(r.status.every((s) => s.state === 'failed' && s.failure === 'aborted')).toBe(true);
  });

  it('a stop during startup leaves no process', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'a', { noInit: true }), server(c, 'b')]);
    const p = go(m);
    expect(await waitFor(() => alive(c.tag) >= 2)).toBe(true);
    await m.stop();
    await p;
    expect(alive(c.tag)).toBe(0);
  });

  it('a server that never answers initialize fails with startup_timeout on the real clock and is gone', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'slow', { noInit: true }, { startupTimeoutMs: 150 }),
      server(c, 'good'),
    ]);
    const r = await go(m);
    expect(r.status.find((s) => s.name === 'slow')).toMatchObject({
      state: 'failed',
      failure: 'startup_timeout',
    });
    expect(r.status.find((s) => s.name === 'good')?.state).toBe('ready');
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it('a program that is not there fails with spawn and the others run', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'gone', {}, { command: '/no/such/program' }),
      server(c, 'good'),
    ]);
    const r = await go(m);
    expect(r.status.find((s) => s.name === 'gone')).toMatchObject({
      state: 'failed',
      failure: 'start_failed',
    });
    expect(r.status.find((s) => s.name === 'good')?.state).toBe('ready');
  });

  it('a relative command is refused', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'rel', {}, { command: './server' })]);
    const r = await go(m);
    expect(r.status[0]).toMatchObject({ state: 'failed', failure: 'start_failed' });
  });

  it('a program found on a PATH entry inside the project is not started, though the server runs in its private directory', async () => {
    const c = fresh();
    const fake = join(c.projectRoot, 'node_modules', '.bin');
    mkdirSync(fake, { recursive: true });
    symlinkSync(process.execPath, join(fake, 'srv'));
    const m = manager(c, [server(c, 'a', {}, { command: 'srv' })], {
      env: { PATH: `${fake}:/usr/bin` },
    });
    const r = await go(m);
    expect(r.status[0]).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(alive(c.tag)).toBe(0);
  });

  it('the private directory is created with mode 0700, is the working directory, and a symlink in its place is refused', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'a', { tools: [{ name: 'cwd', inputSchema: { type: 'object' } }] }),
    ]);
    const r = await go(m);
    const dir = join(c.dataDir, 'mcp', 'a');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(said(await toolOf(r.tools, 'mcp__a__cwd').run({}, ctx()))).toBe(dir);
    await m.stop();

    const c2 = fresh();
    mkdirSync(join(c2.dataDir, 'mcp'), { mode: 0o700 });
    const other = join(c2.dataDir, 'elsewhere');
    mkdirSync(other);
    symlinkSync(other, join(c2.dataDir, 'mcp', 'a'));
    const m2 = manager(c2, [server(c2, 'a')]);
    const r2 = await go(m2);
    expect(r2.status[0]).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(alive(c2.tag)).toBe(0);
  });

  it('cwd project runs the server in the project root', async () => {
    const c = fresh();
    const m = manager(c, [
      server(
        c,
        'a',
        { tools: [{ name: 'cwd', inputSchema: { type: 'object' } }] },
        { cwd: 'project' },
      ),
    ]);
    const r = await go(m);
    expect(r.status[0]).toMatchObject({ cwd: 'project' });
    expect(said(await toolOf(r.tools, 'mcp__a__cwd').run({}, ctx()))).toBe(c.projectRoot);
    expect(existsSync(join(c.dataDir, 'mcp', 'a'))).toBe(false);
  });

  it('the environment holds only the allow list, the passthrough names and the literal env', async () => {
    const c = fresh();
    const parent = {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: '/home/someone',
      PASSED: 'passed-value',
      RELAY_SECRET_THING: 'nope',
      NODE_OPTIONS: '--max-old-space-size=64',
      FRAPTO_RELAY_TOKEN: 'sk-canary-0123456789abcdefghijkl',
      SSH_AUTH_SOCK: '/tmp/agent',
    };
    const m = manager(
      c,
      [
        server(
          c,
          'a',
          { tools: [{ name: 'env', inputSchema: { type: 'object' } }] },
          { envPassthrough: ['PASSED'], env: { LIT: 'lit', FRAPTO_X: 'y' } },
        ),
      ],
      { env: parent },
    );
    const r = await go(m);
    const env = JSON.parse(said(await toolOf(r.tools, 'mcp__a__env').run({}, ctx()))) as Record<
      string,
      string
    >;
    expect(env['PASSED']).toBe('[redacted]'); // it is there (its value is a registered secret: the host redacts it in the result)
    expect(env['LIT']).toBe('lit');
    for (const bad of [
      'RELAY_SECRET_THING',
      'NODE_OPTIONS',
      'SSH_AUTH_SOCK',
      'FRAPTO_RELAY_TOKEN',
      'FRAPTO_X',
    ])
      expect(Object.keys(env)).not.toContain(bad);
    const mark = markOf.get(m) as string;
    expect(env['FRAPTO_CHILD_MARK']).toBe(mark);
    const allowed = new Set([
      'PATH',
      'HOME',
      'TERM',
      'NO_COLOR',
      'GIT_TERMINAL_PROMPT',
      'PAGER',
      'LANG',
      'LC_ALL',
      'PASSED',
      'LIT',
      'FRAPTO_CHILD_MARK',
      'PWD',
      'SHLVL',
      '_',
      'OLDPWD',
    ]);
    for (const k of Object.keys(env)) expect(allowed.has(k), k).toBe(true);
  });

  it('a flood of list_changed lines stops that server and the other keeps working (real clock)', async () => {
    const c = fresh();
    const m = manager(c, [
      server(c, 'flood', { tools: [{ name: 'flood', inputSchema: { type: 'object' } }] }),
      server(c, 'calm'),
    ]);
    const r = await go(m);
    const out = toolOf(r.tools, 'mcp__flood__flood').run({ lines: 400_000 }, ctx());
    await out;
    expect(await waitFor(() => stateOf(m, 'flood') === 'failed', 20_000)).toBe(true);
    expect(m.status().find((s) => s.name === 'flood')?.failure).toBe('protocol');
    expect(m.status().find((s) => s.name === 'calm')?.state).toBe('ready');
    expect((await toolOf(r.tools, 'mcp__calm__echo').run({}, ctx())).isError).toBeFalsy();
    expect(await waitFor(() => alive(c.tag) === 1)).toBe(true); // only calm is left
    expect(MCP_FLOOD_MAX_LINES).toBeLessThan(400_000);
  });

  for (const kind of ['nul', 'utf8', 'deep', 'blank'] as const) {
    it(`a flood of ${kind} lines (none of them a message) stops that server; the other keeps working`, async () => {
      const c = fresh();
      const m = manager(c, [
        server(c, 'junk', { tools: [{ name: 'junk', inputSchema: { type: 'object' } }] }),
        server(c, 'calm'),
      ]);
      const r = await go(m);
      await toolOf(r.tools, 'mcp__junk__junk').run({ kind, lines: 300_000 }, ctx());
      expect(await waitFor(() => stateOf(m, 'junk') === 'failed', 20_000)).toBe(true);
      expect(m.status().find((s) => s.name === 'junk')?.failure).toBe('protocol');
      expect(m.status().find((s) => s.name === 'calm')?.state).toBe('ready');
      expect(await waitFor(() => alive(c.tag) === 1)).toBe(true);
    });
  }

  it('the values of env_passthrough and literal env are redacted from diagnostics and results by the manager itself', async () => {
    const c = fresh();
    const passed = 'hunter2-passthrough-VALUE';
    const literal = 'LIT-VALUE-xyz-0123';
    const m = manager(
      c,
      [
        server(
          c,
          'a',
          {
            tools: [{ name: 'env', inputSchema: { type: 'object' } }],
            stderr: `token=${passed} lit=${literal}\n`,
          },
          { envPassthrough: ['LEAKY'], env: { LIT: literal } },
        ),
      ],
      { env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/h', LEAKY: passed } },
    );
    const r = await go(m);
    expect(await waitFor(() => m.diagnostics('a').includes('token='))).toBe(true);
    const diag = m.diagnostics('a');
    expect(diag).not.toContain(passed);
    expect(diag).not.toContain(literal);
    const result = (await toolOf(r.tools, 'mcp__a__env').run({}, ctx())).content;
    expect(result).not.toContain(passed);
    expect(result).not.toContain(literal);
    expect(result).toContain('[redacted]');
  });

  it('stop also ends a server group of its owner that the manager lost track of', async () => {
    const c = fresh();
    const owner = {};
    const m = manager(c, [server(c, 'a')], { owner });
    await go(m);
    const lost = spawnServer({
      name: 'lost',
      command: process.execPath,
      args: [script, 'mcp', JSON.stringify({ tag: `${c.tag}-lost` })],
      cwd: c.dataDir,
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/h' },
      mark: markOf.get(m) as string,
      sandbox: undefined,
      owner,
    });
    marks.push(`${c.tag}-lost`);
    expect(await waitFor(() => alive(`${c.tag}-lost`) === 1)).toBe(true);
    await m.stop();
    expect(await waitFor(() => alive(`${c.tag}-lost`) === 0)).toBe(true);
    void lost;
  });

  it('stop answers only when nothing of the server is left, also under load (grandchild)', async () => {
    for (let i = 0; i < 5; i++) {
      const c = fresh();
      const m = manager(c, [server(c, 'a', { grandchild: c.tag })]);
      await go(m);
      expect(await waitFor(() => alive(c.tag) >= 2)).toBe(true);
      await m.stop();
      expect(alive(c.tag)).toBe(0); // no waiting: stop() is the wait
    }
  });

  it('the stderr tail is available as diagnostics, redacted', async () => {
    const c = fresh();
    const canary = 'sk-canary-0123456789abcdefghijkl';
    const m = manager(c, [server(c, 'a', { stderr: `warming up key=${canary}\n` })], {
      redact: createRedactor([canary]),
    });
    await go(m);
    expect(await waitFor(() => m.diagnostics('a').includes('warming up'))).toBe(true);
    expect(m.diagnostics('a')).not.toContain(canary);
  });
});

// ---------------------------------------------------------------- the real sandbox

let sandboxBin: string | undefined;
let sandboxStatus: SandboxStatus = { state: 'off' };
beforeAll(async () => {
  const det = await detectSandboxPinned({
    platform: 'linux',
    which: (n) => findSandboxTool(n),
    selfTest: (k, b) => selfTest(k, { bin: b }),
  });
  sandboxStatus = det.status;
  if (det.status.state === 'active') sandboxBin = det.bin;
});

d('McpManager with the real sandbox', () => {
  const sandboxOpts = (c: Case): Partial<McpManagerOptions> => ({
    sandbox: {
      status: sandboxStatus,
      config: { mode: 'auto' },
      resolve: (srv, o) => {
        if (sandboxBin === undefined) return undefined;
        const r = resolveSandbox({
          kind: 'bubblewrap',
          mode: 'auto',
          config: { network: srv.network, hide: [], writable: srv.writable },
          root: o.root,
          home: join(c.dataDir, '..', 'home'),
          protectedRoots: [join(c.dataDir, '..', 'protected')],
          bin: sandboxBin,
          exists: existsSync,
          list: (dir) => readdirSync(dir),
        });
        return r.ok ? r.resolved : undefined;
      },
    },
  });

  it('a server inside the sandbox writes in its private directory and not outside; status says active', async (t) => {
    if (sandboxBin === undefined) return t.skip();
    const c = fresh();
    const outside = join(c.projectRoot, 'outside.txt');
    const inside = join(c.dataDir, 'mcp', 'a', 'inside.txt');
    const m = manager(
      c,
      [server(c, 'a', { tools: [{ name: 'writefile', inputSchema: { type: 'object' } }] })],
      sandboxOpts(c),
    );
    const r = await go(m);
    expect(r.status[0]).toMatchObject({ state: 'ready', sandbox: 'active' });
    expect(r.warnings.filter((w) => w.startsWith('not_sandboxed:'))).toEqual([]);
    const w = toolOf(r.tools, 'mcp__a__writefile');
    expect(said(await w.run({ path: inside }, ctx()))).toBe('wrote');
    expect(readFileSync(inside, 'utf8')).toBe('x');
    expect(said(await w.run({ path: outside }, ctx()))).toMatch(/^failed:/);
    expect(existsSync(outside)).toBe(false);
    await m.stop();
    expect(alive(c.tag)).toBe(0);
  });

  it('sandbox = "off" for one server runs it plainly and says off', async (t) => {
    if (sandboxBin === undefined) return t.skip();
    const c = fresh();
    const outside = join(c.projectRoot, 'plain.txt');
    const m = manager(
      c,
      [
        server(
          c,
          'plain',
          { tools: [{ name: 'writefile', inputSchema: { type: 'object' } }] },
          { sandbox: 'off' },
        ),
      ],
      sandboxOpts(c),
    );
    const r = await go(m);
    expect(r.status[0]).toMatchObject({ state: 'ready', sandbox: 'off' });
    expect(said(await toolOf(r.tools, 'mcp__plain__writefile').run({ path: outside }, ctx()))).toBe(
      'wrote',
    );
  });

  it('require_sandbox with a sandbox that is unavailable starts no process', async () => {
    const c = fresh();
    const m = manager(c, [server(c, 'a'), server(c, 'b')], {
      requireSandbox: true,
      sandbox: {
        status: { state: 'unavailable', reason: 'self_test_failed' },
        config: { mode: 'auto' },
        resolve: () => undefined,
      },
    });
    const r = await go(m);
    expect(r.status.map((s) => s.failure)).toEqual(['sandbox_required', 'sandbox_required']);
    expect(alive(c.tag)).toBe(0);
  });
});
