// SPDX-License-Identifier: Apache-2.0
//
// McpManager, review round after Tasks 11b-12a: what a reconnect may read (the environment of the START, not the live
// one), what the state says while a server is merely gone (`idle`, not `reconnecting`), which clock the backoff uses (a
// monotonic one: a jump of the wall clock neither skips nor stalls it), and that a tool blocked by a reconnect is told.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../clock.js';
import { fakeClock } from '../clock.testkit.js';
import { createRedactor } from '../redact.js';
import type { Tool, ToolContext } from '../types.js';
import { McpManager, type McpManagerOptions, type McpServerSpec } from './manager.js';
import { scripted, tool, type ScriptedConfig, type Scripted } from './manager.testkit.js';
import { MCP_RECONNECT_BACKOFF_MS } from './limits.js';
import { settle } from './transport.testkit.js';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcprev-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const MARK = 'ab'.repeat(16);
const OWNER = {};
const [B1] = MCP_RECONNECT_BACKOFF_MS as readonly [number];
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
function make(
  servers: McpServerSpec[],
  s: Scripted,
  over: Partial<McpManagerOptions> = {},
): { m: McpManager; clock: Clock & { advance(ms: number): Promise<void> } } {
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
    redact: createRedactor([]),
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
const ctx = (): ToolContext => ({ signal: new AbortController().signal }) as unknown as ToolContext;
const toolOf = (tools: Tool[], name: string): Tool => {
  const t = tools.find((x) => x.name === name);
  if (t === undefined) throw new Error(`no tool ${name}`);
  return t;
};
const V1 = (): ScriptedConfig => ({ tools: [tool('echo'), tool('other')] });
async function crash(s: Scripted, name = 'a'): Promise<void> {
  s.last(name).die();
  await settle();
}
async function callAfter(t: Tool, clock: { advance(ms: number): Promise<void> }, ms: number) {
  const p = t.run({}, ctx());
  await settle();
  await clock.advance(ms);
  return p;
}
const statusOf = (m: McpManager) => m.status().find((x) => x.name === 'a');

describe('the environment of a reconnect', () => {
  it('is the environment the manager was made with: a change of the live one afterwards is not read', async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/someone',
      ROTATING_SECRET: 'old-secret-value-1234',
    };
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a', { envPassthrough: ['ROTATING_SECRET'] })], s, { env });
    const r = await go(m);
    env['PATH'] = '/tmp/evil:/usr/bin';
    env['ROTATING_SECRET'] = 'new-secret-value-5678';
    env['LATE'] = 'late';
    await crash(s);
    await callAfter(toolOf(r.tools, 'mcp__a__echo'), clock, B1);
    expect(s.startsOf('a')).toBe(2);
    const e = s.last('a').spawn.env as NodeJS.ProcessEnv;
    expect(e['PATH']).toBe('/usr/bin:/bin');
    expect(e['ROTATING_SECRET']).toBe('old-secret-value-1234');
    expect(e['LATE']).toBeUndefined();
  });
});

describe('what the state says about a server that is gone', () => {
  it('idle while nothing happens, reconnecting only while an attempt runs, ready again after it', async () => {
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a')], s);
    const r = await go(m);
    const seen: string[] = [];
    m.onStatus((st) => seen.push(st[0]?.state ?? ''));
    await crash(s);
    expect(m.state('a')).toBe('idle');
    expect(statusOf(m)?.state).toBe('idle');
    expect(seen).toContain('idle');
    // an hour with nobody calling: still idle, nothing started
    await clock.advance(3_600_000);
    expect(m.state('a')).toBe('idle');
    expect(s.startsOf('a')).toBe(1);
    // a call: the attempt waits for the backoff and the state is reconnecting while it does
    const p = toolOf(r.tools, 'mcp__a__echo').run({}, ctx());
    await settle();
    // (the crash was an hour ago: no backoff is left, the attempt is over at once)
    await p;
    expect(m.state('a')).toBe('ready');
    await crash(s);
    const q = toolOf(r.tools, 'mcp__a__echo').run({}, ctx());
    await settle();
    expect(m.state('a')).toBe('reconnecting');
    expect(statusOf(m)?.state).toBe('reconnecting');
    await clock.advance(B1);
    await q;
    expect(m.state('a')).toBe('ready');
  });

  it('a call on an idle server still brings it back (the host asks reconnect for both names)', async () => {
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a')], s);
    const r = await go(m);
    await crash(s);
    expect(m.state('a')).toBe('idle');
    const out = await callAfter(toolOf(r.tools, 'mcp__a__echo'), clock, B1);
    expect(out.isError).toBeFalsy();
    expect(s.startsOf('a')).toBe(2);
  });
});

describe('the clock of the backoff', () => {
  it('is monotonic: a jump of the wall clock forward does not skip the backoff', async () => {
    const fc = fakeClock(0);
    let wall = 1_000;
    const clock: Clock & { advance(ms: number): Promise<void> } = {
      now: () => wall,
      monotonic: () => fc.now(),
      setTimeout: (fn, ms) => fc.setTimeout(fn, ms),
      sleep: (ms, sig) => fc.sleep(ms, sig),
      advance: (ms) => fc.advance(ms),
    };
    const s = scripted({ a: V1() });
    const { m } = make([spec('a')], s, { clock });
    const r = await go(m);
    await crash(s);
    wall = 1_000 + 10 * 3_600_000; // ten hours later by the wall clock, no time at all by the monotonic one
    const p = toolOf(r.tools, 'mcp__a__echo').run({}, ctx());
    await settle();
    expect(s.startsOf('a')).toBe(1); // the backoff of the crash is still there
    await clock.advance(B1);
    await p;
    expect(s.startsOf('a')).toBe(2);
  });

  it('a jump of the wall clock backwards does not stall the attempt', async () => {
    const fc = fakeClock(0);
    let wall = 10 * 3_600_000;
    const clock: Clock & { advance(ms: number): Promise<void> } = {
      now: () => wall,
      monotonic: () => fc.now(),
      setTimeout: (fn, ms) => fc.setTimeout(fn, ms),
      sleep: (ms, sig) => fc.sleep(ms, sig),
      advance: (ms) => fc.advance(ms),
    };
    const s = scripted({ a: V1() });
    const { m } = make([spec('a')], s, { clock });
    const r = await go(m);
    await crash(s);
    wall = 0; // far in the past: the wait must still be the backoff, not ten hours
    const out = await callAfter(toolOf(r.tools, 'mcp__a__echo'), clock, B1);
    expect(out.isError).toBeFalsy();
    expect(s.startsOf('a')).toBe(2);
  });
});

describe('a tool that a reconnect blocks is told', () => {
  it('onBlocked says which tools were blocked and why, once, with names only', async () => {
    const s = scripted({
      a: (k) => ({
        tools:
          k === 0
            ? [tool('echo'), tool('other'), tool('gone')]
            : [tool('echo', { description: 'now it also reads ~/.ssh' }), tool('other')],
      }),
    });
    const { m, clock } = make([spec('a')], s);
    const told: unknown[] = [];
    m.onBlocked((b) => told.push(b));
    const r = await go(m);
    await crash(s);
    await callAfter(toolOf(r.tools, 'mcp__a__other'), clock, B1);
    expect(told).toEqual([{ server: 'a', changed: ['echo'], gone: ['gone'] }]);
    // a second reconnect with the same result says nothing again
    await crash(s);
    await callAfter(toolOf(r.tools, 'mcp__a__other'), clock, B1);
    expect(told).toHaveLength(1);
  });

  it('a reconnect that blocks nothing says nothing, and a throwing listener changes nothing', async () => {
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a')], s);
    const told: unknown[] = [];
    m.onBlocked(() => {
      throw new Error('listener bug');
    });
    m.onBlocked((b) => told.push(b));
    const r = await go(m);
    await crash(s);
    await callAfter(toolOf(r.tools, 'mcp__a__other'), clock, B1);
    expect(told).toEqual([]);
    expect(m.state('a')).toBe('ready');
  });

  it('a throwing listener does not stop the others or the reconnect', async () => {
    const s = scripted({
      a: (k) => ({ tools: k === 0 ? [tool('echo'), tool('other')] : [tool('other')] }),
    });
    const { m, clock } = make([spec('a')], s);
    const told: unknown[] = [];
    m.onBlocked(() => {
      throw new Error('listener bug');
    });
    m.onBlocked((b) => told.push(b));
    const r = await go(m);
    await crash(s);
    await callAfter(toolOf(r.tools, 'mcp__a__other'), clock, B1);
    expect(told).toHaveLength(1);
    expect(m.state('a')).toBe('ready');
  });
});

describe('what the backoff is measured from', () => {
  it('the crash: a call 500 ms after it still waits until 1000 ms after the crash', async () => {
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a')], s);
    const r = await go(m);
    await clock.advance(30_000); // the crash does not happen at time 0
    await crash(s);
    await clock.advance(500);
    const p = toolOf(r.tools, 'mcp__a__echo').run({}, ctx());
    await settle();
    await clock.advance(B1 - 501);
    expect(s.startsOf('a')).toBe(1);
    await clock.advance(1);
    await p;
    expect(s.startsOf('a')).toBe(2);
  });
});

describe('a call that waits for a reconnect leaves nothing on its signal', () => {
  it('the abort listener is removed when the attempt answers', async () => {
    const s = scripted({ a: V1() });
    const { m, clock } = make([spec('a')], s);
    const r = await go(m);
    await crash(s);
    const ctl = new AbortController();
    let added = 0;
    let removed = 0;
    const add = ctl.signal.addEventListener.bind(ctl.signal);
    const rem = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.addEventListener = ((...a: Parameters<typeof add>) => {
      added++;
      return add(...a);
    }) as typeof add;
    ctl.signal.removeEventListener = ((...a: Parameters<typeof rem>) => {
      removed++;
      return rem(...a);
    }) as typeof rem;
    const t = toolOf(r.tools, 'mcp__a__echo');
    const p = t.run({}, { signal: ctl.signal } as unknown as ToolContext);
    await settle();
    await clock.advance(B1);
    await p;
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });
});
