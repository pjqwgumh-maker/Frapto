// SPDX-License-Identifier: Apache-2.0
//
// `watchMcp`: what the client is told about the MCP servers after `session.start` answered. A server that keeps
// changing state cannot flood the client (a burst, then at most one message per interval), and it cannot leave the
// client with a stale state either: the LATEST list is always told in the end.
import type { McpServerStatus } from '@frapto/agent-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mcpReport, sandboxReport, watchMcp } from './status.ts';

const srv = (state: McpServerStatus['state'], name = 'files'): McpServerStatus => ({
  name,
  state,
  tools: 1,
  dropped: 0,
  sandbox: 'active',
  cwd: 'private',
  listChanged: 0,
});

function rig(max = 3, coalesceMs = 1000) {
  let current: McpServerStatus[] = [srv('starting')];
  const listeners: (() => void)[] = [];
  const pushed: { method: string; servers?: { state: string }[] }[] = [];
  const rt = {
    mcp: {
      status: () => current,
      onStatus: (f: () => void) => {
        listeners.push(f);
        return () => void listeners.splice(listeners.indexOf(f), 1);
      },
    },
    warnings: [] as string[],
    display: { render: (s: string) => s },
  };
  const stop = watchMcp({
    rt: rt as never,
    baseline: undefined,
    seenWarnings: 0,
    push: (method, params) =>
      void pushed.push({ method, ...(params as { servers?: { state: string }[] }) }),
    redact: (t) => t,
    cut: (t) => t,
    maxWarningChars: 100,
    maxWarnings: 10,
    maxStatuses: max,
    coalesceMs,
  });
  const set = (...list: McpServerStatus[]): void => {
    current = list;
    for (const f of [...listeners]) f();
  };
  const states = () =>
    pushed.filter((p) => p.method === 'mcp.status').map((p) => p.servers![0]!.state);
  return { set, stop, states, pushed };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('mcp.status over the cap', () => {
  it('tells the first changes at once, up to the burst', () => {
    const r = rig(3);
    expect(r.states()).toEqual(['starting']);
    r.set(srv('ready'));
    r.set(srv('reconnecting'));
    expect(r.states()).toEqual(['starting', 'ready', 'reconnecting']);
  });

  it('after the burst a flipping server is coalesced, and the LAST state is told: the client is never stale', () => {
    const r = rig(2);
    r.set(srv('ready')); // burst 2 of 2
    expect(r.states()).toEqual(['starting', 'ready']);
    for (let i = 0; i < 50; i++) r.set(srv(i % 2 === 0 ? 'failed' : 'ready'));
    r.set(srv('reconnecting')); // the final state
    expect(r.states()).toEqual(['starting', 'ready']); // nothing yet: held
    vi.advanceTimersByTime(1000);
    expect(r.states()).toEqual(['starting', 'ready', 'reconnecting']);
    // nothing more is sent for a state that was told already
    vi.advanceTimersByTime(10_000);
    expect(r.states()).toHaveLength(3);
  });

  it('at most one message per interval however often it flips, and it keeps going (it does not stop for good)', () => {
    const r = rig(1);
    let told = r.states().length;
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 20; i++) r.set(srv(i % 2 === 0 ? 'failed' : 'ready'));
      r.set(srv(round % 2 === 0 ? 'idle' : 'disabled'));
      vi.advanceTimersByTime(1000);
      expect(r.states().length, `round ${round}`).toBe(told + 1);
      told++;
    }
    expect(r.states().at(-1)).toBe('idle');
  });

  it('a state that returns to what the client was told is not sent again', () => {
    const r = rig(1);
    r.set(srv('failed'));
    r.set(srv('starting')); // back to the told state before the interval ended
    vi.advanceTimersByTime(5000);
    expect(r.states()).toEqual(['starting']);
  });

  it('nothing is told after stop, and a held list is dropped with it', () => {
    const r = rig(1);
    r.set(srv('ready'));
    r.stop();
    vi.advanceTimersByTime(5000);
    expect(r.states()).toEqual(['starting']);
    r.set(srv('failed'));
    expect(r.states()).toEqual(['starting']);
  });

  it('a state held back stays held when the interval is the one that started it, not earlier', () => {
    const r = rig(1, 1000);
    r.set(srv('ready'));
    vi.advanceTimersByTime(999);
    expect(r.states()).toEqual(['starting']);
    vi.advanceTimersByTime(1);
    expect(r.states()).toEqual(['starting', 'ready']);
  });
});

describe('what the wire is allowed to say', () => {
  it('an active sandbox that does not name its tool is not reported as active', () => {
    const r = sandboxReport({
      mode: 'auto',
      status: { state: 'active', network: true } as never,
    } as never);
    expect(r).toEqual({ state: 'unavailable', reason: 'unknown', mode: 'auto' });
    const ok = sandboxReport({
      mode: 'auto',
      status: { state: 'active', kind: 'bubblewrap', network: true },
    } as never);
    expect(ok).toEqual({
      state: 'active',
      kind: 'bubblewrap',
      network: true,
      unixSockets: false,
      mode: 'auto',
    });
  });

  it('an entry with a state, sandbox or cwd it does not know, or an odd name, is left out, one by one', () => {
    const good = srv('ready', 'ok');
    const bad = [
      { ...srv('ready', 'a'), state: 'weird' },
      { ...srv('ready', 'b'), sandbox: 'maybe' },
      { ...srv('ready', 'c'), cwd: '/etc' },
      srv('ready', 'has space'),
      srv('ready', ''),
      null,
    ] as never[];
    const out = mcpReport([...bad, good]);
    expect(out.map((x) => x.name)).toEqual(['ok']);
    // each of the three filters alone is enough to leave an entry out
    for (const one of bad.slice(0, 3)) expect(mcpReport([one])).toEqual([]);
  });

  it('nothing but the allowed members is put on the wire, and a failure that is not a code word is dropped', () => {
    const e = {
      ...srv('failed'),
      failure: 'start_failed',
      command: 'rm',
      args: ['-rf'],
      env: { TOKEN: 'x' },
      listChanged: 3,
    } as never;
    expect(Object.keys(mcpReport([e])[0]!).sort()).toEqual(
      ['cwd', 'failure', 'name', 'sandbox', 'state', 'tools'].sort(),
    );
    expect(mcpReport([{ ...srv('failed'), failure: 'Has Space' } as never])[0]).not.toHaveProperty(
      'failure',
    );
  });
});
