// SPDX-License-Identifier: Apache-2.0
//
// McpManager against in-memory servers (manager.testkit.ts): isolation of failures, honest sandbox status, the
// environment and directories a server is given, the caps, the pins, the flood limits and an orderly stop. Time is
// the fake clock's; nothing waits. The real processes are manager.process.test.ts.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeClock } from '../clock.testkit.js';
import { createRedactor } from '../redact.js';
import { STDERR_KEEP_BYTES } from '../shell/serverProcess.js';
import type { ResolvedSandbox } from '../shell/sandbox.js';
import type { Tool, ToolContext, SandboxStatus } from '../types.js';
import { MCP_PROTOCOL_VERSION } from './client.js';
import {
  McpManager,
  type McpManagerOptions,
  type McpServerSpec,
  type McpServerStatus,
} from './manager.js';
import { scripted, tool, type Scripted } from './manager.testkit.js';
import {
  MAX_CONCURRENT_CALLS_PER_SERVER,
  MAX_DEFINITIONS_BYTES,
  MAX_TOOLS_PER_SERVER,
  MAX_TOOLS_TOTAL,
  MCP_FLOOD_MAX_BYTES,
  MCP_FLOOD_MAX_LINES,
  MCP_FLOOD_MAX_LIST_CHANGED,
  MCP_FLOOD_MAX_OVERSIZE,
  MCP_FLOOD_WINDOW_MS,
  MCP_LIST_CHANGED_DEBOUNCE_MS,
} from './limits.js';
import { settle } from './transport.testkit.js';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcpmgr-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const CANARY = 'sk-canary-0123456789abcdefghijkl';
const MARK = 'ab'.repeat(16);
const OWNER = {};
let n = 0;
let dataDir: string;
let projectRoot: string;
const managers: McpManager[] = [];

beforeEach(() => {
  n++;
  const root = join(base, `case-${n}`);
  dataDir = join(root, 'data');
  projectRoot = join(root, 'project');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectRoot, { recursive: true });
  dataDir = realpathSync(dataDir);
  projectRoot = realpathSync(projectRoot);
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
});

function spec(name: string, over: Partial<McpServerSpec> = {}): McpServerSpec {
  return {
    name,
    command: '/usr/bin/true',
    args: [],
    env: {},
    envPassthrough: [],
    cwd: 'private',
    enabled: true,
    timeoutMs: 60_000,
    startupTimeoutMs: 20_000,
    maxResultBytes: 262_144,
    sandbox: 'inherit',
    network: false,
    writable: [],
    ...over,
  };
}

const ACTIVE: SandboxStatus = {
  state: 'active',
  kind: 'bubblewrap',
  network: true,
  unixSockets: false,
};
const fakeResolved = (): ResolvedSandbox =>
  ({
    kind: 'bubblewrap',
    mode: 'auto',
    bin: '/usr/bin/bwrap',
    profile: { root: '/x', writable: [], hide: [], protect: [], network: false },
    wrap: (_t, inner) => ({ file: inner.file, argv: [...inner.argv] }),
  }) as ResolvedSandbox;

function make(
  servers: McpServerSpec[],
  s: Scripted,
  over: Partial<McpManagerOptions> = {},
): { m: McpManager; clock: ReturnType<typeof fakeClock> } {
  const clock = fakeClock(0);
  const m = new McpManager({
    servers,
    requireSandbox: false,
    env: { PATH: '/usr/bin:/bin', HOME: '/home/someone' },
    dataDir,
    projectRoot,
    sandbox: { status: { state: 'off' }, config: { mode: 'off' }, resolve: () => undefined },
    mark: MARK,
    owner: OWNER,
    redact: createRedactor([CANARY]),
    reservedNames: new Set(),
    clock,
    launch: s.launch,
    stopTimings: { graceMs: 1, termMs: 1 },
    ...over,
  });
  managers.push(m);
  return { m, clock };
}
const go = (m: McpManager) => m.start(new AbortController().signal);
const byName = (st: McpServerStatus[], name: string): McpServerStatus => {
  const x = st.find((s) => s.name === name);
  if (x === undefined) throw new Error(`no status for ${name}`);
  return x;
};
const ctx = (signal: AbortSignal = new AbortController().signal): ToolContext =>
  ({ signal }) as unknown as ToolContext;
const names = (tools: Tool[]): string[] => tools.map((t) => t.name);
const many = (count: number, prefix = 't'): unknown[] =>
  Array.from({ length: count }, (_, i) => tool(`${prefix}${i}`));

describe('failure isolation', () => {
  it('one server failing to start does not stop the others', async () => {
    const s = scripted({ bad: { spawnError: 'enoent' } });
    const { m } = make([spec('bad'), spec('good')], s);
    const r = await go(m);
    expect(byName(r.status, 'bad')).toMatchObject({
      state: 'failed',
      failure: 'start_failed',
      tools: 0,
    });
    expect(byName(r.status, 'good')).toMatchObject({ state: 'ready', tools: 1 });
    expect(names(r.tools)).toEqual(['mcp__good__echo']);
  });

  it('a server that never answers initialize fails with startup_timeout and is stopped', async () => {
    const s = scripted({ slow: { initialize: 'never' } });
    const { m, clock } = make([spec('slow', { startupTimeoutMs: 5_000 }), spec('good')], s);
    const p = go(m);
    await settle();
    expect(s.byName('slow').stops).toBe(0); // still waiting: nothing has run out
    await clock.advance(4_999);
    expect(s.byName('slow').stops).toBe(0);
    await clock.advance(1);
    const r = await p;
    expect(byName(r.status, 'slow')).toMatchObject({ state: 'failed', failure: 'startup_timeout' });
    expect(byName(r.status, 'good').state).toBe('ready');
    expect(s.byName('slow').stops).toBeGreaterThanOrEqual(1);
    expect(s.byName('slow').gone).toBe(true);
  });

  it('startup is one deadline for the handshake and the listing together', async () => {
    const s = scripted({ slow: { list: 'never' } });
    const { m, clock } = make([spec('slow', { startupTimeoutMs: 7_000 })], s);
    const p = go(m);
    await settle();
    await clock.advance(7_000);
    const r = await p;
    expect(byName(r.status, 'slow')).toMatchObject({ state: 'failed', failure: 'startup_timeout' });
    expect(s.byName('slow').gone).toBe(true);
  });

  it('a server with a bad protocol version fails with protocol', async () => {
    const s = scripted({ old: { protocolVersion: '1999-01-01' } });
    const { m } = make([spec('old')], s);
    const r = await go(m);
    expect(byName(r.status, 'old')).toMatchObject({ state: 'failed', failure: 'protocol' });
    expect(s.byName('old').gone).toBe(true);
  });

  it('a server without the tools capability fails with protocol', async () => {
    const s = scripted({ none: { capabilities: {} } });
    const { m } = make([spec('none')], s);
    const r = await go(m);
    expect(byName(r.status, 'none')).toMatchObject({ state: 'failed', failure: 'protocol' });
  });

  it('a server that dies before it answers fails with crashed', async () => {
    const s = scripted({ dies: { initialize: 'exit' } });
    const { m } = make([spec('dies'), spec('good')], s);
    const r = await go(m);
    expect(byName(r.status, 'dies')).toMatchObject({ state: 'failed', failure: 'crashed' });
    expect(byName(r.status, 'good').state).toBe('ready');
  });

  it('a spawn failure caused by the sandbox is reported as sandbox_required, never retried plain', async () => {
    const s = scripted({ boxed: { spawnError: 'sandbox' } });
    const { m } = make([spec('boxed')], s);
    const r = await go(m);
    expect(byName(r.status, 'boxed')).toMatchObject({
      state: 'failed',
      failure: 'sandbox_required',
    });
    expect(s.servers).toHaveLength(0);
  });

  it('a disabled server is not started and says disabled', async () => {
    const s = scripted();
    const { m } = make([spec('off', { enabled: false }), spec('on')], s);
    const r = await go(m);
    expect(byName(r.status, 'off')).toMatchObject({ state: 'disabled', tools: 0 });
    expect(s.servers.map((x) => x.name)).toEqual(['on']);
  });

  it('starts all servers at once: none waits for another', async () => {
    const s = scripted({
      a: { initialize: 'never' },
      b: { initialize: 'never' },
      c: { initialize: 'never' },
    });
    const { m, clock } = make([spec('a'), spec('b'), spec('c')], s);
    const p = go(m);
    await settle();
    expect(s.servers.map((x) => x.name)).toEqual(['a', 'b', 'c']);
    await clock.advance(20_000);
    await p;
  });

  it('at most 8 servers run; the rest are disabled with a warning, and duplicate or bad names are not started', async () => {
    const s = scripted();
    const list = Array.from({ length: 10 }, (_, i) => spec(`s${i}`));
    const { m } = make([...list, spec('s0'), spec('Bad Name')], s);
    const r = await go(m);
    expect(s.servers).toHaveLength(8);
    expect(r.status.filter((x) => x.state === 'ready')).toHaveLength(8);
    expect(byName(r.status, 's8').state).toBe('disabled');
    expect(r.warnings.filter((w) => w.startsWith('too_many_servers:'))).toHaveLength(2);
    expect(r.warnings.some((w) => w.startsWith('duplicate_server:'))).toBe(true);
    expect(r.warnings.some((w) => w.startsWith('bad_server_name:'))).toBe(true);
    expect(r.status.some((x) => x.name === 'Bad Name')).toBe(false);
  });

  it('start called twice starts each server once and answers the same', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    const [x, y] = await Promise.all([go(m), go(m)]);
    expect(y).toBe(x);
    expect(s.servers).toHaveLength(1);
  });
});

describe('tools', () => {
  it('a tool with a bad definition is dropped with a warning and the others load', async () => {
    const s = scripted({
      a: {
        tools: [tool('good'), { name: 'bad', inputSchema: { type: 'string' } }, tool('also_good')],
      },
    });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(names(r.tools)).toEqual(['mcp__a__also_good', 'mcp__a__good']);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'ready', tools: 2, dropped: 1 });
    const w = r.warnings.filter((x) => x.startsWith('tool_dropped:'));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('"bad"');
    expect(w[0]).toContain('schema_not_object');
  });

  it('tools over 64 per server are cut with a warning', async () => {
    const s = scripted({ a: { tools: many(MAX_TOOLS_PER_SERVER + 6) } });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(r.tools).toHaveLength(MAX_TOOLS_PER_SERVER);
    expect(r.warnings.some((w) => w.startsWith('tools_truncated:'))).toBe(true);
  });

  it('tools over 128 in total are cut in the order of the configuration, whoever answers first', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    // the first server in the configuration is the last to answer
    const s = scripted({
      a: { tools: many(64, 'a'), gate },
      b: { tools: many(64, 'b') },
      c: { tools: many(10, 'c') },
    });
    const { m } = make([spec('a'), spec('b'), spec('c')], s);
    const p = go(m);
    await settle(100);
    release();
    const r = await p;
    expect(r.tools).toHaveLength(MAX_TOOLS_TOTAL);
    expect(byName(r.status, 'a').tools).toBe(64);
    expect(byName(r.status, 'b').tools).toBe(64);
    expect(byName(r.status, 'c')).toMatchObject({ tools: 0, dropped: 10 });
    expect(r.warnings.some((w) => w.startsWith('tools_capped:'))).toBe(true);
  });

  it('definitions over the byte cap in total are cut, in the order of the configuration', async () => {
    const props = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `p${i}`,
        { type: 'string', description: 'd'.repeat(250) },
      ]),
    );
    const big = (name: string): unknown =>
      tool(name, { description: 'x', inputSchema: { type: 'object', properties: props } });
    const list = Array.from({ length: 7 }, (_, i) => big(`t${i}`));
    const s = scripted({ a: { tools: list }, b: { tools: list }, c: { tools: list } });
    const { m } = make([spec('a'), spec('b'), spec('c')], s);
    const r = await go(m);
    const total = r.tools.reduce(
      (sum, t) => sum + Buffer.byteLength(JSON.stringify(t.parameters)),
      0,
    );
    expect(total).toBeLessThanOrEqual(MAX_DEFINITIONS_BYTES);
    expect(r.tools.length).toBeGreaterThan(0);
    expect(byName(r.status, 'a').tools).toBeGreaterThan(0);
    expect(byName(r.status, 'c').tools).toBeLessThan(byName(r.status, 'a').tools);
    expect(r.warnings.some((w) => w.startsWith('definitions_capped:'))).toBe(true);
  });

  it('a tool named like a builtin never shadows it', async () => {
    const s = scripted({ fs: { tools: [tool('read'), tool('write')] } });
    const { m } = make([spec('fs')], s, { reservedNames: new Set(['mcp__fs__read']) });
    const r = await go(m);
    expect(names(r.tools)).toEqual(['mcp__fs__write']);
    expect(byName(r.status, 'fs').dropped).toBe(1);
    expect(
      r.warnings.some((w) => w.startsWith('tool_dropped:') && w.includes('collides_with_existing')),
    ).toBe(true);
  });

  it('two tools that collapse to the same name are both dropped', async () => {
    const s = scripted({ a: { tools: [tool('x.y'), tool('x_y'), tool('other')] } });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(names(r.tools)).toEqual(['mcp__a__other']);
    expect(byName(r.status, 'a').dropped).toBe(2);
    expect(r.warnings.filter((w) => w.includes('ambiguous'))).toHaveLength(2);
  });

  it('names are resolved once over all servers: a collision between two servers drops both', async () => {
    // mcp__x__y__z is `x` + `y__z` and also `x__y` + `z`
    const s = scripted({ x: { tools: [tool('y__z'), tool('k')] }, x__y: { tools: [tool('z')] } });
    const { m } = make([spec('x'), spec('x__y')], s);
    const r = await go(m);
    expect(names(r.tools)).toEqual(['mcp__x__k']);
    expect(byName(r.status, 'x')).toMatchObject({ tools: 1, dropped: 1 });
    expect(byName(r.status, 'x__y')).toMatchObject({ tools: 0, dropped: 1 });
  });

  it('the result does not depend on which server answers first', async () => {
    const run = async (firstA: boolean): Promise<string[]> => {
      let release: () => void = () => {};
      const gate = new Promise<void>((res) => {
        release = res;
      });
      const s = scripted({
        x: { tools: [tool('y__z')], ...(firstA ? {} : { gate }) },
        x__y: { tools: [tool('z')], ...(firstA ? { gate } : {}) },
      });
      const { m } = make([spec('x'), spec('x__y')], s);
      const p = go(m);
      await settle(100);
      release();
      const r = await p;
      return [...names(r.tools), ...r.warnings];
    };
    expect(await run(true)).toEqual(await run(false));
  });

  it('tools_allow exposes only the listed tools, and says nothing about the others', async () => {
    const s = scripted({
      a: {
        tools: [tool('keep'), tool('skip'), { name: 'skipbad', inputSchema: 5 }, tool('x', {})],
      },
    });
    const { m } = make([spec('a', { toolsAllow: ['keep'] })], s);
    const r = await go(m);
    expect(names(r.tools)).toEqual(['mcp__a__keep']);
    expect(byName(r.status, 'a')).toMatchObject({ tools: 1, dropped: 0 });
    expect(r.warnings.filter((w) => w.startsWith('tool_dropped:'))).toEqual([]);
  });

  it('an empty tools_allow exposes nothing', async () => {
    const s = scripted();
    const { m } = make([spec('a', { toolsAllow: [] })], s);
    const r = await go(m);
    expect(r.tools).toEqual([]);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'ready', tools: 0, dropped: 0 });
  });

  it('every registered tool is pinned to its definition hash and nothing else is', async () => {
    const s = scripted({
      a: { tools: [tool('one'), tool('two'), { name: 'bad', inputSchema: 1 }] },
    });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(r.tools).toHaveLength(2);
    const one = m.pinnedHash('a', 'one');
    const two = m.pinnedHash('a', 'two');
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(two).toMatch(/^[0-9a-f]{64}$/);
    expect(one).not.toBe(two);
    expect(m.pinnedHash('a', 'bad')).toBeUndefined();
    expect(m.pinnedHash('a', 'never-listed')).toBeUndefined();
    expect(m.pinnedHash('nobody', 'one')).toBeUndefined();
    expect(m.pinnedHash('a', '__proto__')).toBeUndefined();
    expect(m.pinnedHash('a', 'constructor')).toBeUndefined();
  });

  it('a tool built by the manager runs end to end through the host (pinned, ready)', async () => {
    const s = scripted({
      a: {
        call: (name, args) => ({
          result: { content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }] },
        }),
      },
    });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    const t = r.tools[0] as Tool;
    expect(t.alwaysAsk).toBe(true);
    const out = await t.run({ k: 1 }, ctx());
    expect(out.isError).toBeFalsy();
    expect(out.content).toContain('echo:{"k":1}');
  });

  it('a call for a tool that was not registered is refused without asking the server', async () => {
    const s = scripted({ a: { tools: [tool('one'), { name: 'bad', inputSchema: 1 }] } });
    const { m } = make([spec('a')], s);
    await go(m);
    const before = s.byName('a').requestsOf('tools/call').length;
    await expect(m.call('a', 'bad', {}, { signal: ctx().signal })).rejects.toMatchObject({
      name: 'McpError',
    });
    await expect(m.call('a', 'unlisted', {}, { signal: ctx().signal })).rejects.toMatchObject({
      name: 'McpError',
    });
    await expect(m.call('ghost', 'one', {}, { signal: ctx().signal })).rejects.toMatchObject({
      name: 'McpError',
    });
    expect(s.byName('a').requestsOf('tools/call')).toHaveLength(before);
  });

  it('a list_changed notification does not list again and does not change the pins', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    await go(m);
    const pin = m.pinnedHash('a', 'echo');
    s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    expect(s.byName('a').requestsOf('tools/list')).toHaveLength(1);
    expect(m.pinnedHash('a', 'echo')).toBe(pin);
    expect(m.status()[0]?.listChanged).toBe(1);
  });
});

describe('calls', () => {
  it('a call over the concurrency cap answers busy, and is served again once one ends', async () => {
    const s = scripted({
      a: {
        tools: [tool('hang'), tool('echo')],
        call: (name) =>
          name === 'hang' ? undefined : { result: { content: [{ type: 'text', text: 'ok' }] } },
      },
    });
    const { m } = make([spec('a')], s);
    await go(m);
    const aborts = Array.from(
      { length: MAX_CONCURRENT_CALLS_PER_SERVER },
      () => new AbortController(),
    );
    const held = aborts.map((c) =>
      m.call('a', 'hang', {}, { signal: c.signal }).catch((e: unknown) => e),
    );
    await settle();
    expect(s.byName('a').requestsOf('tools/call')).toHaveLength(MAX_CONCURRENT_CALLS_PER_SERVER);
    const fifth = await m.call('a', 'echo', {}, { signal: ctx().signal });
    expect(fifth.isError).toBe(true);
    expect(JSON.stringify(fifth.content)).toContain('busy');
    // the busy answer never reached the server
    expect(s.byName('a').requestsOf('tools/call')).toHaveLength(MAX_CONCURRENT_CALLS_PER_SERVER);
    (aborts[0] as AbortController).abort();
    await held[0];
    const sixth = await m.call('a', 'echo', {}, { signal: ctx().signal });
    expect(sixth.isError).toBe(false);
    for (const c of aborts) c.abort();
    await Promise.all(held);
  });

  it('the cap is per server: another server is not busy', async () => {
    const s = scripted({ a: { tools: [tool('hang')], call: () => undefined } });
    const { m } = make([spec('a'), spec('b')], s);
    await go(m);
    const cs = Array.from({ length: MAX_CONCURRENT_CALLS_PER_SERVER }, () => new AbortController());
    const held = cs.map((c) =>
      m.call('a', 'hang', {}, { signal: c.signal }).catch(() => undefined),
    );
    await settle();
    const other = await m.call('b', 'echo', {}, { signal: ctx().signal });
    expect(other.isError).toBe(false);
    for (const c of cs) c.abort();
    await Promise.all(held);
  });

  it("the server's own call timeout is the one from its table", async () => {
    const s = scripted({ a: { tools: [tool('hang')], call: () => undefined } });
    const { m, clock } = make([spec('a', { timeoutMs: 3_000 })], s);
    await go(m);
    const p = m.call('a', 'hang', {}, { signal: ctx().signal }).catch((e: unknown) => e);
    await settle();
    await clock.advance(2_999);
    let done = false;
    void p.then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    await clock.advance(1);
    expect(await p).toMatchObject({ code: 'timeout' });
  });
});

describe('what a server is given', () => {
  it('cwd private is the default: a 0700 directory of the manager, not the project', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    const r = await go(m);
    const dir = join(dataDir, 'mcp', 'a');
    expect(s.byName('a').spawn.cwd).toBe(dir);
    expect(byName(r.status, 'a').cwd).toBe('private');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'mcp')).mode & 0o777).toBe(0o700);
    expect(s.byName('a').spawn.cwd).not.toBe(projectRoot);
  });

  it('cwd project runs the server in the project root and says so in /mcp', async () => {
    const s = scripted();
    const { m } = make([spec('a', { cwd: 'project' }), spec('b')], s);
    const r = await go(m);
    expect(s.byName('a').spawn.cwd).toBe(projectRoot);
    expect(byName(r.status, 'a').cwd).toBe('project');
    expect(byName(r.status, 'b').cwd).toBe('private');
    expect(existsSync(join(dataDir, 'mcp', 'a'))).toBe(false); // no private directory made for it
  });

  it('a program found on PATH inside the project is refused: the project root is always denied', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    await go(m);
    const o = s.byName('a').spawn;
    expect(o.denyInside).toContain(projectRoot);
    expect(o.owner).toBe(OWNER);
    expect(o.mark).toBe(MARK);
    expect(o.name).toBe('a');
  });

  it('a symlink in place of the private directory is refused and nothing is started', async () => {
    mkdirSync(join(dataDir, 'mcp'), { mode: 0o700 });
    const elsewhere = join(base, `elsewhere-${n}`);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(dataDir, 'mcp', 'a'));
    const s = scripted();
    const { m } = make([spec('a'), spec('b')], s);
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(byName(r.status, 'b').state).toBe('ready');
    expect(s.servers.map((x) => x.name)).toEqual(['b']);
  });

  it('a symlink in place of the mcp directory is refused too', async () => {
    const elsewhere = join(base, `elsewhere2-${n}`);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(dataDir, 'mcp'));
    const s = scripted();
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(s.servers).toHaveLength(0);
    expect(lstatSync(join(dataDir, 'mcp')).isSymbolicLink()).toBe(true);
  });

  it('an existing private directory with wider rights is tightened to 0700', async () => {
    mkdirSync(join(dataDir, 'mcp', 'a'), { recursive: true, mode: 0o755 });
    const s = scripted();
    const { m } = make([spec('a')], s);
    await go(m);
    expect(statSync(join(dataDir, 'mcp', 'a')).mode & 0o777).toBe(0o700);
  });

  it('the environment holds the allow list, the passthrough names and the literal env, nothing else', async () => {
    const s = scripted();
    const { m } = make(
      [
        spec('a', {
          envPassthrough: ['MY_TOKEN_NAME', 'ABSENT_NAME'],
          env: {
            LITERAL: 'v',
            PATH: '/opt/x/bin',
            FRAPTO_SNEAKY: '1',
            frapto_lower: '2',
            ...(JSON.parse('{"__proto__":"x"}') as Record<string, string>),
          },
        }),
      ],
      s,
      {
        env: {
          PATH: '/usr/bin:/bin',
          HOME: '/home/someone',
          MY_TOKEN_NAME: CANARY,
          OTHER_SECRET: CANARY,
          NODE_OPTIONS: '--require /evil.js',
          LD_PRELOAD: '/evil.so',
          SSH_AUTH_SOCK: '/tmp/agent',
          FRAPTO_RELAY_TOKEN: CANARY,
          FRAPTO_CHILD_MARK: 'ff'.repeat(16),
          ANTHROPIC_API_KEY: CANARY,
        },
      },
    );
    await go(m);
    const env = s.byName('a').spawn.env;
    expect(env['MY_TOKEN_NAME']).toBe(CANARY); // the person named it
    expect(env['LITERAL']).toBe('v');
    expect(env['PATH']).toBe('/opt/x/bin'); // a literal wins over the inherited value
    expect(env['HOME']).toBe('/home/someone');
    for (const bad of [
      'OTHER_SECRET',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'SSH_AUTH_SOCK',
      'ANTHROPIC_API_KEY',
      'ABSENT_NAME',
    ])
      expect(Object.keys(env)).not.toContain(bad);
    expect(Object.keys(env).filter((k) => k.toUpperCase().startsWith('FRAPTO_'))).toEqual([]);
    expect(Object.hasOwn(env, '__proto__')).toBe(false);
    expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
    const allowed = new Set([
      'PATH',
      'HOME',
      'TERM',
      'NO_COLOR',
      'GIT_TERMINAL_PROMPT',
      'PAGER',
      'LANG',
      'LC_ALL',
      'MY_TOKEN_NAME',
      'LITERAL',
    ]);
    for (const k of Object.keys(env)) expect(allowed.has(k), k).toBe(true);
  });

  it('two servers get their own environment', async () => {
    const s = scripted();
    const { m } = make([spec('a', { env: { WHO: 'a' } }), spec('b', { env: { WHO: 'b' } })], s);
    await go(m);
    expect(s.byName('a').spawn.env['WHO']).toBe('a');
    expect(s.byName('b').spawn.env['WHO']).toBe('b');
  });

  it('the program and its arguments are passed as an argv, untouched', async () => {
    const s = scripted();
    const { m } = make(
      [spec('a', { command: '/opt/srv/run', args: ['--flag', '$(touch x)', 'a b'] })],
      s,
    );
    await go(m);
    const o = s.byName('a').spawn;
    expect(o.command).toBe('/opt/srv/run');
    expect(o.args).toEqual(['--flag', '$(touch x)', 'a b']);
  });
});

describe('the sandbox', () => {
  it('an unsandboxed server produces a not sandboxed warning and status.sandbox none', async () => {
    const s = scripted();
    const unavailable: SandboxStatus = { state: 'unavailable', reason: 'tool_missing' };
    const { m } = make([spec('a')], s, {
      sandbox: { status: unavailable, config: { mode: 'auto' }, resolve: () => undefined },
    });
    const r = await go(m);
    expect(byName(r.status, 'a').sandbox).toBe('none');
    expect(r.warnings.filter((w) => w.startsWith('not_sandboxed:'))).toHaveLength(1);
    expect(r.warnings.find((w) => w.startsWith('not_sandboxed:'))).toContain('"a"');
    expect(s.byName('a').spawn.sandbox).toBeUndefined();
  });

  it('a server that wrote sandbox = "off" and a sandbox turned off say off, each with the warning', async () => {
    const s = scripted();
    const { m } = make([spec('a', { sandbox: 'off' }), spec('b')], s, {
      sandbox: { status: ACTIVE, config: { mode: 'auto' }, resolve: () => fakeResolved() },
    });
    const r = await go(m);
    expect(byName(r.status, 'a').sandbox).toBe('off');
    expect(byName(r.status, 'b').sandbox).toBe('active');
    expect(r.warnings.filter((w) => w.startsWith('not_sandboxed:'))).toHaveLength(1);
    expect(s.byName('a').spawn.sandbox).toBeUndefined();
    const m2 = make([spec('c')], scripted(), {
      sandbox: { status: { state: 'off' }, config: { mode: 'off' }, resolve: () => undefined },
    });
    expect(byName((await go(m2.m)).status, 'c').sandbox).toBe('off');
  });

  it('an active sandbox is resolved with the private directory as its root and handed to the spawn', async () => {
    const s = scripted();
    const asked: { name: string; root: string }[] = [];
    const resolved = fakeResolved();
    const { m } = make([spec('a'), spec('p', { cwd: 'project' })], s, {
      sandbox: {
        status: ACTIVE,
        config: { mode: 'auto' },
        resolve: (server, o) => {
          asked.push({ name: server.name, root: o.root });
          return resolved;
        },
      },
    });
    const r = await go(m);
    expect(asked.sort((x, y) => x.name.localeCompare(y.name))).toEqual([
      { name: 'a', root: join(dataDir, 'mcp', 'a') },
      { name: 'p', root: projectRoot },
    ]);
    expect(s.byName('a').spawn.sandbox).toBe(resolved);
    expect(byName(r.status, 'a').sandbox).toBe('active');
    expect(r.warnings.filter((w) => w.startsWith('not_sandboxed:'))).toEqual([]);
  });

  it('a profile that is refused for one server leaves that server unsandboxed with the warning (not required)', async () => {
    const s = scripted();
    const { m } = make([spec('a'), spec('b')], s, {
      sandbox: {
        status: ACTIVE,
        config: { mode: 'auto' },
        resolve: (srv) => (srv.name === 'a' ? undefined : fakeResolved()),
      },
    });
    const r = await go(m);
    expect(byName(r.status, 'a').sandbox).toBe('none');
    expect(byName(r.status, 'b').sandbox).toBe('active');
    expect(s.byName('a').spawn.sandbox).toBeUndefined();
  });

  it('require_sandbox with no active sandbox starts no server', async () => {
    const s = scripted();
    const { m } = make([spec('a'), spec('b'), spec('off', { enabled: false })], s, {
      requireSandbox: true,
      sandbox: {
        status: { state: 'unavailable', reason: 'self_test_failed' },
        config: { mode: 'auto' },
        resolve: () => fakeResolved(),
      },
    });
    const r = await go(m);
    expect(s.servers).toEqual([]);
    expect(byName(r.status, 'a')).toMatchObject({
      state: 'failed',
      failure: 'sandbox_required',
      tools: 0,
    });
    expect(byName(r.status, 'b')).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
    expect(byName(r.status, 'off').state).toBe('disabled');
    expect(existsSync(join(dataDir, 'mcp'))).toBe(false); // not even a directory was made
    expect(r.tools).toEqual([]);
  });

  it('require_sandbox with the sandbox switched off starts no server', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s, {
      requireSandbox: true,
      sandbox: { status: { state: 'off' }, config: { mode: 'off' }, resolve: () => fakeResolved() },
    });
    const r = await go(m);
    expect(s.servers).toEqual([]);
    expect(byName(r.status, 'a').failure).toBe('sandbox_required');
  });

  it('required mode with no sandbox does not start the server', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s, {
      sandbox: {
        status: { state: 'unavailable', reason: 'tool_missing' },
        config: { mode: 'required' },
        resolve: () => undefined,
      },
    });
    const r = await go(m);
    expect(s.servers).toEqual([]);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
  });

  it('required mode and a server that wrote sandbox = "off": that server is not started, a sandboxed one is', async () => {
    const s = scripted();
    const { m } = make([spec('a', { sandbox: 'off' }), spec('b')], s, {
      sandbox: { status: ACTIVE, config: { mode: 'required' }, resolve: () => fakeResolved() },
    });
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
    expect(byName(r.status, 'b')).toMatchObject({ state: 'ready', sandbox: 'active' });
    expect(s.servers.map((x) => x.name)).toEqual(['b']);
  });

  it('required and a profile refused for one server: that server is not started, never plain', async () => {
    const s = scripted();
    const { m } = make([spec('a'), spec('b')], s, {
      requireSandbox: true,
      sandbox: {
        status: ACTIVE,
        config: { mode: 'auto' },
        resolve: (srv) => (srv.name === 'a' ? undefined : fakeResolved()),
      },
    });
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
    expect(s.servers.map((x) => x.name)).toEqual(['b']);
  });

  it('a launcher that started the server without the sandbox it was given is refused and stopped', async () => {
    const s = scripted({ a: { sandboxed: false } });
    const { m } = make([spec('a')], s, {
      sandbox: { status: ACTIVE, config: { mode: 'auto' }, resolve: () => fakeResolved() },
    });
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'sandbox_required' });
    expect(s.byName('a').gone).toBe(true);
  });

  it('a sandbox that is not required does not change what is started', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s, {
      sandbox: { status: ACTIVE, config: { mode: 'auto' }, resolve: () => fakeResolved() },
    });
    const r = await go(m);
    expect(r.tools).toHaveLength(1);
  });
});

describe('what is said about a server', () => {
  it('status never contains the command line, the arguments or the environment', async () => {
    const s = scripted({ bad: { spawnError: 'enoent' }, odd: { protocolVersion: 'x' } });
    const sneaky = {
      command: '/opt/very-secret-cmd',
      args: [`--key=${CANARY}`, 'argument-needle'],
      env: { SOME: 'env-needle' },
    };
    const { m } = make([spec('bad', sneaky), spec('odd', sneaky), spec('ok', sneaky)], s);
    const r = await go(m);
    const text = JSON.stringify([r.status, m.status(), r.warnings]);
    for (const needle of [CANARY, 'very-secret-cmd', 'argument-needle', 'env-needle'])
      expect(text).not.toContain(needle);
    expect(Object.keys(byName(r.status, 'ok')).sort()).toEqual([
      'cwd',
      'dropped',
      'listChanged',
      'name',
      'sandbox',
      'state',
      'tools',
    ]);
  });

  it('status() is a copy', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    await go(m);
    const x = m.status();
    (x[0] as McpServerStatus).tools = 99;
    expect(m.status()[0]?.tools).toBe(1);
  });

  it('diagnostics are the stderr tail with secrets redacted and escape sequences gone', async () => {
    const s = scripted({
      a: { stderr: `boot \u001b[31mred\u001b[0m key=${CANARY}\nline2 \u001b]0;title\u0007end` },
    });
    const { m } = make([spec('a')], s);
    const r = await go(m);
    const d = m.diagnostics('a');
    expect(d).toContain('boot');
    expect(d).toContain('line2');
    expect(d).not.toContain(CANARY);
    expect(d).not.toContain('\u001b');
    expect(d).not.toContain('\u0007');
    expect(JSON.stringify(r)).not.toContain('boot'); // the model-facing side carries none of it
    expect(m.diagnostics('nobody')).toBe('');
  });

  it('diagnostics are cut to the kept size', async () => {
    const s = scripted({ a: { stderr: `${'z'.repeat(20_000)}` } });
    const { m } = make([spec('a')], s);
    await go(m);
    expect(Buffer.byteLength(m.diagnostics('a'))).toBeLessThanOrEqual(8192);
  });

  it('a redactor or a stderr reader that throws leaves empty diagnostics, not an error', async () => {
    const s = scripted({ a: { stderr: 'x' } });
    const { m } = make([spec('a')], s, {
      redact: () => {
        throw new Error('boom');
      },
    });
    await go(m);
    expect(m.diagnostics('a')).toBe('');
  });
});

describe('a hostile flood', () => {
  it('list_changed notifications are counted live and announced at most once per debounce window', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    const seen: number[] = [];
    m.onStatus((st) => seen.push(st[0]?.listChanged ?? -1));
    for (let i = 0; i < 50; i++) s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    expect(m.status()[0]?.listChanged).toBe(50);
    expect(seen).toEqual([]);
    await clock.advance(MCP_LIST_CHANGED_DEBOUNCE_MS - 1);
    expect(seen).toEqual([]);
    await clock.advance(1);
    expect(seen).toEqual([50]);
    s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    expect(seen).toEqual([50]);
    await clock.advance(MCP_LIST_CHANGED_DEBOUNCE_MS);
    expect(seen).toEqual([50, 51]);
  });

  it('a stream of list_changed beyond the cap in one window stops the server; the others go on', async () => {
    const s = scripted();
    const { m } = make([spec('flood'), spec('calm')], s);
    await go(m);
    for (let i = 0; i < MCP_FLOOD_MAX_LIST_CHANGED; i++)
      s.byName('flood').notify('notifications/tools/list_changed');
    await settle();
    expect(byName(m.status(), 'flood').state).toBe('ready'); // at the cap, not over it
    s.byName('flood').notify('notifications/tools/list_changed');
    await settle();
    expect(byName(m.status(), 'flood')).toMatchObject({ state: 'failed', failure: 'protocol' });
    expect(s.byName('flood').gone).toBe(true);
    expect(byName(m.status(), 'calm').state).toBe('ready');
    const out = await m.call('calm', 'echo', {}, { signal: ctx().signal });
    expect(out.isError).toBe(false);
  });

  it('list_changed counts start again when the window has passed', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    for (let i = 0; i < MCP_FLOOD_MAX_LIST_CHANGED; i++)
      s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    for (let i = 0; i < MCP_FLOOD_MAX_LIST_CHANGED; i++)
      s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    expect(byName(m.status(), 'a').state).toBe('ready');
    expect(m.status()[0]?.listChanged).toBe(2 * MCP_FLOOD_MAX_LIST_CHANGED);
  });

  it('too many lines of any kind in one window stop the server', async () => {
    const s = scripted();
    const { m, clock } = make([spec('flood'), spec('calm')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS); // the handshake's own lines belong to the first window
    s.byName('flood').flood(MCP_FLOOD_MAX_LINES);
    await settle();
    expect(byName(m.status(), 'flood').state).toBe('ready');
    s.byName('flood').flood(1);
    await settle();
    expect(byName(m.status(), 'flood')).toMatchObject({ state: 'failed', failure: 'protocol' });
    expect(s.byName('flood').gone).toBe(true);
    expect(byName(m.status(), 'calm').state).toBe('ready');
  });

  it('the line count is per window: the same lines spread over windows are fine', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    for (let w = 0; w < 4; w++) {
      s.byName('a').flood(MCP_FLOOD_MAX_LINES);
      await settle();
      await clock.advance(MCP_FLOOD_WINDOW_MS);
    }
    expect(byName(m.status(), 'a').state).toBe('ready');
  });

  it('a flood of oversize lines stops the server', async () => {
    const s = scripted();
    const { m } = make([spec('flood')], s);
    await go(m);
    for (let i = 0; i < MCP_FLOOD_MAX_OVERSIZE; i++) s.byName('flood').mem.pushOversize();
    await settle();
    expect(byName(m.status(), 'flood').state).toBe('ready');
    s.byName('flood').mem.pushOversize();
    await settle();
    expect(byName(m.status(), 'flood')).toMatchObject({ state: 'failed', failure: 'protocol' });
  });

  it('too many bytes in one window stop the server', async () => {
    const s = scripted();
    const { m } = make([spec('flood')], s);
    await go(m);
    const line = `{"jsonrpc":"2.0","method":"notifications/message","params":{"x":"${'y'.repeat(4_000_000)}"}}`;
    for (let i = 0; i < 16; i++) s.byName('flood').flood(1, line);
    await settle();
    expect(byName(m.status(), 'flood').state).toBe('ready');
    for (let i = 0; i < 2; i++) s.byName('flood').flood(1, line);
    await settle();
    expect(byName(m.status(), 'flood')).toMatchObject({ state: 'failed', failure: 'protocol' });
  });

  it('lines after the flood stop are not read', async () => {
    const s = scripted();
    const { m } = make([spec('flood')], s);
    await go(m);
    s.byName('flood').flood(MCP_FLOOD_MAX_LINES + 1);
    await settle();
    const before = m.status()[0]?.listChanged;
    s.byName('flood').notify('notifications/tools/list_changed');
    await settle();
    expect(m.status()[0]?.listChanged).toBe(before);
  });
});

describe('a server that dies later', () => {
  it('goes idle; its call fails closed; the others are not touched (the reconnect is manager.reconnect.test.ts)', async () => {
    const s = scripted({
      a: {
        tools: [tool('crash')],
        call: (_n, _a, srv) => {
          srv.die();
          return undefined;
        },
      },
    });
    const { m } = make([spec('a'), spec('b')], s);
    const r = await go(m);
    const seen: McpServerStatus[][] = [];
    m.onStatus((st) => seen.push(st));
    const t = r.tools.find((x) => x.name === 'mcp__a__crash') as Tool;
    const out = await t.run({}, ctx());
    expect(out).toMatchObject({ isError: true, content: 'server connection closed' });
    await settle();
    expect(byName(m.status(), 'a')).toMatchObject({ state: 'idle', tools: 1 });
    expect(byName(m.status(), 'a').failure).toBeUndefined();
    expect(seen.some((st) => byName(st, 'a').state === 'idle')).toBe(true);
    expect(byName(m.status(), 'b').state).toBe('ready');
    expect(m.state('a')).toBe('idle');
    expect(m.state('b')).toBe('ready');
    expect(m.pinnedHash('a', 'crash')).toMatch(/^[0-9a-f]{64}$/); // the pin stays: a reconnect compares with it
  });

  it('a server that exits between its listing and the end of the start is failed, not ready', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const s = scripted({ a: {}, b: { gate } });
    const { m } = make([spec('a'), spec('b')], s);
    const p = go(m);
    await settle(100);
    s.byName('a').die(); // a is listed and waiting for b
    await settle();
    release();
    const r = await p;
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'crashed' });
    expect(names(r.tools)).toEqual(['mcp__b__echo']);
  });
});

describe('stop', () => {
  it('stops every server, is idempotent, and leaves them disabled', async () => {
    const s = scripted();
    const { m } = make([spec('a'), spec('b')], s);
    await go(m);
    const p1 = m.stop();
    const p2 = m.stop();
    expect(p2).toBe(p1);
    await p1;
    await m.stop();
    for (const x of s.servers) {
      expect(x.gone).toBe(true);
      expect(x.stops).toBe(1);
    }
    expect(m.status().map((x) => x.state)).toEqual(['disabled', 'disabled']);
    expect(m.state('a')).toBe('disabled');
  });

  it('stop before start starts nothing, and a later start starts nothing', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    await m.stop();
    const r = await go(m);
    expect(s.servers).toEqual([]);
    expect(r.tools).toEqual([]);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'aborted' });
  });

  it('stop during startup ends every server that was started and the start answers', async () => {
    const s = scripted({ a: { initialize: 'never' }, b: { list: 'never' }, c: {} });
    const { m } = make([spec('a'), spec('b'), spec('c')], s);
    const p = go(m);
    await settle();
    await m.stop();
    const r = await p;
    for (const x of s.servers) expect(x.gone).toBe(true);
    expect(r.tools).toEqual([]);
    for (const x of r.status) expect(x.state === 'failed' || x.state === 'disabled').toBe(true);
    expect(byName(r.status, 'a').failure).toBe('aborted');
  });

  it('an already aborted signal starts nothing', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    const c = new AbortController();
    c.abort();
    const r = await m.start(c.signal);
    expect(s.servers).toEqual([]);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'aborted' });
    expect(existsSync(join(dataDir, 'mcp', 'a'))).toBe(false);
  });

  it('aborting the start half way ends the servers that were started', async () => {
    const s = scripted({ a: { initialize: 'never' }, b: { initialize: 'never' } });
    const { m } = make([spec('a'), spec('b')], s);
    const c = new AbortController();
    const p = m.start(c.signal);
    await settle();
    expect(s.servers).toHaveLength(2);
    c.abort();
    const r = await p;
    for (const x of s.servers) expect(x.gone).toBe(true);
    expect(r.tools).toEqual([]);
    expect(byName(r.status, 'a').failure).toBe('aborted');
    expect(byName(r.status, 'b').failure).toBe('aborted');
  });

  it('stop without a start is harmless, and an in-flight call fails when the server is stopped', async () => {
    const s = scripted({ a: { tools: [tool('hang')], call: () => undefined } });
    const { m } = make([spec('a')], s);
    await go(m);
    const p = m.call('a', 'hang', {}, { signal: ctx().signal }).catch((e: unknown) => e);
    await settle();
    await m.stop();
    expect(await p).toMatchObject({ code: 'closed' });
  });
});

describe('the interface holds', () => {
  it('McpStartResult has the documented shape', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    const r = await go(m);
    expect(Object.keys(r).sort()).toEqual(['status', 'tools', 'warnings']);
    expect(MCP_PROTOCOL_VERSION).toBe('2025-06-18');
  });
});

describe('the edges of the interface', () => {
  const sig = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });

  it('calls on a server that is not ready, or not known, are refused', async () => {
    const s = scripted({ bad: { spawnError: 'enoent' } });
    const { m } = make([spec('bad'), spec('off', { enabled: false })], s);
    await go(m);
    await expect(m.call('bad', 't', {}, sig())).rejects.toMatchObject({ code: 'closed' });
    await expect(m.call('off', 't', {}, sig())).rejects.toMatchObject({ code: 'closed' });
    await expect(m.call('nope', 't', {}, sig())).rejects.toMatchObject({ code: 'closed' });
  });

  it('state says starting while it starts, unknown is failed, and the rest as they are', async () => {
    const s = scripted({ slow: { gate: new Promise<void>(() => undefined) } });
    const { m } = make([spec('slow'), spec('off', { enabled: false })], s);
    void go(m);
    await settle();
    expect(m.state('slow')).toBe('starting');
    expect(m.state('off')).toBe('disabled');
    expect(m.state('nope')).toBe('failed');
  });

  it('a server with a number that is not usable is not started, the others are', async () => {
    for (const over of [
      { timeoutMs: 0 },
      { startupTimeoutMs: -1 },
      { maxResultBytes: 0 },
      { maxResultBytes: 1.5 },
    ]) {
      const s = scripted();
      const { m } = make([spec('a', over), spec('b')], s);
      const r = await go(m);
      expect(byName(r.status, 'a').state).toBe('disabled');
      expect(byName(r.status, 'b').state).toBe('ready');
      expect(r.warnings.some((w) => w.startsWith('bad_server_config:'))).toBe(true);
    }
    const s = scripted();
    const { m } = make([spec('a', { maxResultBytes: 1 })], s);
    expect(byName((await go(m)).status, 'a').state).toBe('ready');
  });

  it('diagnostics of an unknown or never-started server is empty', async () => {
    const s = scripted();
    const { m } = make([spec('off', { enabled: false })], s);
    await go(m);
    expect(m.diagnostics('off')).toBe('');
    expect(m.diagnostics('nope')).toBe('');
  });

  it('start after stop starts nothing', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s);
    await m.stop();
    const r = await go(m);
    expect(s.servers).toHaveLength(0);
    expect(byName(r.status, 'a').state).not.toBe('ready');
  });

  it('the client says who it is', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s, { clientName: 'frapto-test', clientVersion: '9.9' });
    await go(m);
    expect(JSON.stringify(s.byName('a').requestsOf('initialize'))).toContain('frapto-test');
  });
});

describe('review fixes', () => {
  it('lines that are not messages (blank, NUL, not UTF-8, too deep) count toward the rate cap; the other server goes on', async () => {
    const s = scripted();
    const { m, clock } = make([spec('junk'), spec('calm')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    s.byName('junk').junk(MCP_FLOOD_MAX_LINES);
    await settle();
    expect(byName(m.status(), 'junk').state).toBe('ready'); // at the cap, not over it
    s.byName('junk').junk(1);
    await settle();
    expect(byName(m.status(), 'junk')).toMatchObject({ state: 'failed', failure: 'protocol' });
    expect(s.byName('junk').gone).toBe(true);
    expect(byName(m.status(), 'calm').state).toBe('ready');
  });

  it('junk lines are per window: the same number spread over windows is fine', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    for (let w = 0; w < 4; w++) {
      s.byName('a').junk(MCP_FLOOD_MAX_LINES);
      await settle();
      await clock.advance(MCP_FLOOD_WINDOW_MS);
    }
    expect(byName(m.status(), 'a').state).toBe('ready');
  });

  it('raw bytes count too, whatever the lines are', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    s.byName('a').junk(1, MCP_FLOOD_MAX_BYTES);
    await settle();
    expect(byName(m.status(), 'a').state).toBe('ready');
    s.byName('a').junk(1, 1);
    await settle();
    expect(byName(m.status(), 'a')).toMatchObject({ state: 'failed', failure: 'protocol' });
  });

  it('a flood during startup is reported as the flood (protocol), not as a crash', async () => {
    const s = scripted({ x: { initialize: 'never' } });
    const { m } = make([spec('x')], s);
    const p = go(m);
    await settle();
    s.byName('x').junk(MCP_FLOOD_MAX_LINES + 1);
    const r = await p;
    expect(byName(r.status, 'x')).toMatchObject({ state: 'failed', failure: 'protocol' });
  });

  it('a transport that cannot report raw bytes is counted by the lines it delivers', async () => {
    const s = scripted({ a: { noInbound: true } });
    const { m, clock } = make([spec('a')], s);
    await go(m);
    await clock.advance(MCP_FLOOD_WINDOW_MS);
    s.byName('a').flood(MCP_FLOOD_MAX_LINES);
    await settle();
    expect(byName(m.status(), 'a').state).toBe('ready');
    s.byName('a').flood(1);
    await settle();
    expect(byName(m.status(), 'a').state).toBe('failed');
  });

  it('tools_allow is applied before the 64-tool cap: an allowed tool at index 80 of 100 is there', async () => {
    const s = scripted({ a: { tools: many(100) } });
    const { m } = make([spec('a', { toolsAllow: ['t80', 't81'] })], s);
    const r = await go(m);
    expect(names(r.tools).sort()).toEqual(['mcp__a__t80', 'mcp__a__t81']);
    expect(r.warnings.some((w) => w.startsWith('tools_truncated:'))).toBe(false);
    expect(byName(r.status, 'a').tools).toBe(2);
  });

  it('with tools_allow the cap counts the allowed tools only', async () => {
    const s = scripted({ a: { tools: many(200) } });
    const allow = Array.from({ length: MAX_TOOLS_PER_SERVER + 5 }, (_, i) => `t${i * 2}`);
    const { m } = make([spec('a', { toolsAllow: allow })], s);
    const r = await go(m);
    expect(byName(r.status, 'a').tools).toBe(MAX_TOOLS_PER_SERVER);
    expect(r.warnings.some((w) => w.startsWith('tools_truncated:'))).toBe(true);
  });

  it('the values of env_passthrough and literal env are redacted by the manager, whatever the caller redacts', async () => {
    const passed = 'hunter2-passthrough-VALUE';
    const literal = 'LIT-VALUE-xyz-0123';
    const s = scripted({
      a: {
        stderr: `token=${passed} lit=${literal} tiny=ab\n`,
        call: () => ({
          result: { content: [{ type: 'text', text: `echo ${passed} and ${literal}` }] },
        }),
      },
    });
    const { m } = make(
      [spec('a', { envPassthrough: ['LEAKY'], env: { LIT: literal, TINY: 'ab' } })],
      s,
      {
        redact: createRedactor([]),
        env: { PATH: '/usr/bin', HOME: '/h', LEAKY: passed },
      },
    );
    const r = await go(m);
    const diag = m.diagnostics('a');
    expect(diag).not.toContain(passed);
    expect(diag).not.toContain(literal);
    expect(diag).toContain('tiny=ab'); // under four characters: not a secret worth masking
    const out = await r.tools[0]!.run({}, ctx());
    expect(out.content).not.toContain(passed);
    expect(out.content).not.toContain(literal);
    expect(out.content).toContain('[redacted]');
  });

  it('a secret cut by the start of the diagnostics ring leaves no prefix: the partial first word is dropped', async () => {
    const key = 'sk-canary-0123456789abcdefghijkl';
    // the ring starts 12 characters into the key
    const body = key.slice(12) + ' ' + 'w'.repeat(STDERR_KEEP_BYTES - key.slice(12).length - 1);
    expect(Buffer.byteLength(body)).toBe(STDERR_KEEP_BYTES);
    const s = scripted({ a: { stderr: body } });
    const { m } = make([spec('a')], s, { redact: createRedactor([key]) });
    await go(m);
    expect(m.diagnostics('a')).not.toContain(key.slice(12));
    expect(m.diagnostics('a').startsWith('w')).toBe(true);
  });

  it('diagnostics are cut at a character boundary', async () => {
    const s = scripted({ a: { stderr: `x ${'\u20ac'.repeat(STDERR_KEEP_BYTES)}` } });
    const { m } = make([spec('a')], s);
    await go(m);
    const d = m.diagnostics('a');
    expect(d).not.toContain('\ufffd');
    expect(Buffer.byteLength(d)).toBeLessThanOrEqual(STDERR_KEEP_BYTES);
    expect(Buffer.byteLength(d)).toBeGreaterThan(STDERR_KEEP_BYTES - 3);
  });

  it('a data directory inside the project is refused: nothing starts, no private directory is made', async () => {
    const inside = join(projectRoot, '.data');
    mkdirSync(inside, { mode: 0o700 });
    const s = scripted();
    const { m } = make([spec('a'), spec('b', { cwd: 'project' })], s, { dataDir: inside });
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(s.servers.map((x) => x.name)).toEqual(['b']); // the project is the project: that one is the person's choice
    expect(existsSync(join(inside, 'mcp'))).toBe(false);
  });

  it('a data directory that is the project itself is refused too', async () => {
    const s = scripted();
    const { m } = make([spec('a')], s, { dataDir: projectRoot });
    const r = await go(m);
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'start_failed' });
    expect(existsSync(join(projectRoot, 'mcp'))).toBe(false);
  });

  it('a data directory beside the project (same prefix, other name) is fine', async () => {
    const beside = `${projectRoot}-data`;
    mkdirSync(beside, { mode: 0o700 });
    const s = scripted();
    const { m } = make([spec('a')], s, { dataDir: beside });
    expect(byName((await go(m)).status, 'a').state).toBe('ready');
  });

  it('directories that are made are 0700 from the start, the data directory too', async () => {
    const fresh = join(base, `fresh-${n}`, 'a', 'b');
    const s = scripted();
    const { m } = make([spec('a')], s, { dataDir: fresh });
    await go(m);
    for (const d of [fresh, join(fresh, 'mcp'), join(fresh, 'mcp', 'a')])
      expect(statSync(d).mode & 0o777, d).toBe(0o700);
  });

  it('a directory that was there and is too open is closed to 0700', async () => {
    mkdirSync(join(dataDir, 'mcp'), { mode: 0o755 });
    const s = scripted();
    const { m } = make([spec('a')], s);
    await go(m);
    expect(statSync(join(dataDir, 'mcp')).mode & 0o777).toBe(0o700);
  });

  it('cwd project is the real path of the project, also when the project root is a link', async () => {
    const link = join(base, `link-${n}`);
    symlinkSync(projectRoot, link);
    const s = scripted();
    const { m } = make([spec('a', { cwd: 'project' })], s, { projectRoot: link });
    await go(m);
    expect(s.byName('a').spawn.cwd).toBe(projectRoot);
  });

  it('a listener that changes the status it was given does not change what the next one sees', async () => {
    const s = scripted();
    const { m, clock } = make([spec('a')], s);
    await go(m);
    const seen: string[] = [];
    m.onStatus((st) => {
      st[0]!.state = 'disabled';
    });
    m.onStatus((st) => seen.push(st[0]!.state));
    s.byName('a').notify('notifications/tools/list_changed');
    await settle();
    await clock.advance(MCP_LIST_CHANGED_DEBOUNCE_MS);
    expect(seen).toEqual(['ready']);
  });

  it('a user abort and the deadline together are reported as aborted', async () => {
    const s = scripted({ a: { initialize: 'never' } });
    const { m, clock } = make([spec('a', { startupTimeoutMs: 1000 })], s);
    const ac = new AbortController();
    const p = m.start(ac.signal);
    await settle();
    ac.abort();
    const adv = clock.advance(1000);
    const r = await p;
    await adv;
    expect(byName(r.status, 'a')).toMatchObject({ state: 'failed', failure: 'aborted' });
  });

  it('stop() answers only after a start that is going on has ended', async () => {
    const s = scripted({ a: { initialize: 'never' } });
    const { m } = make([spec('a')], s);
    let ended = false;
    void go(m).then(() => (ended = true));
    await settle();
    await m.stop();
    expect(ended).toBe(true);
  });

  it('stop() waits for every server to be gone', async () => {
    const s = scripted({ a: { noInbound: true }, b: { noInbound: true } });
    const { m } = make([spec('a'), spec('b')], s);
    await go(m);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    for (const x of s.servers) {
      const close = x.mem.transport.close;
      x.mem.transport.close = () => gate.then(() => close());
    }
    let done = false;
    const st = m.stop().then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    release();
    await st;
    expect(done).toBe(true);
  });
});
