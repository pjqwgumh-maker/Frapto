// SPDX-License-Identifier: Apache-2.0
//
// A new session (or a trust change) replaces the runtime: the old runtime's MCP servers are gone before the new
// runtime's are started, so the two never run side by side.
import {
  killAllWith,
  processesWith,
  waitFor,
  writeFakeServer,
} from '@frapto/agent-core/mcp/testing';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type Runtime } from '../compose.ts';
import { createTranslator } from '../messages/index.ts';
import { startHarness, type Harness } from '../testing.ts';
import { createApproverBridge, createHost } from './host-runtime.ts';
import { createTrustOffers } from './trust-offers.ts';

let h: Harness;
let scratch = '';
const tag = `frapto-hostmcp-${process.pid}`;
const live: Runtime[] = [];
beforeEach(async () => {
  h = await startHarness();
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-hostmcp-')));
  const script = writeFakeServer(join(scratch, 'bin'));
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(
    join(h.fraptoHome, 'config', 'cli.toml'),
    `[mcp.servers.fake]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script, 'mcp', JSON.stringify({ tag })])}\n`,
    { mode: 0o600 },
  );
});
afterEach(async () => {
  for (const rt of live.splice(0)) {
    rt.dispose();
    await rt.mcp?.stop();
  }
  killAllWith(tag);
  rmSync(scratch, { recursive: true, force: true });
  await h.cleanup();
});

describe('a new session replaces the runtime', () => {
  it('the new runtime starts its MCP servers only after the old ones have stopped', async () => {
    const bridge = createApproverBridge();
    const build = (mcpAfter?: Promise<void>): Promise<Runtime> =>
      compose({
        args: h.args(),
        env: h.env,
        cwd: h.workspace,
        version: '1',
        approver: bridge.approver,
        home: h.userHome,
        ...(mcpAfter !== undefined ? { mcpAfter } : {}),
      });
    const first = await build();
    live.push(first);
    await first.mcpReady;
    expect(processesWith(tag)).toHaveLength(1);
    const seen: { gateOpen: boolean; oldState: string | undefined; procs: number }[] = [];
    let second: Runtime | undefined;
    const host = createHost({
      rt: first,
      version: '1',
      cwd: first.workspace.root,
      t: createTranslator('en'),
      bridge,
      offers: createTrustOffers(),
      recompose: async (o) => {
        // what compose would see when its gate opens: the old servers must be gone by then
        const gate = o.mcpAfter?.then(() => {
          seen.push({
            gateOpen: true,
            oldState: first.mcp?.status()[0]?.state,
            procs: processesWith(tag).length,
          });
        });
        second = await build(gate);
        live.push(second);
        return second;
      },
    });
    await host.newSession();
    expect(await second?.mcpReady).toBeDefined();
    expect(seen).toEqual([{ gateOpen: true, oldState: 'disabled', procs: 0 }]);
    expect(await waitFor(() => second?.mcp?.status()[0]?.state === 'ready')).toBe(true);
    expect(processesWith(tag)).toHaveLength(1);
  });
});

describe('the host and the state of the MCP servers', () => {
  const makeHost = (
    rt: Runtime,
    recompose?: (o: { mcpAfter?: Promise<void> }) => Promise<Runtime>,
  ) =>
    createHost({
      rt,
      version: '1',
      cwd: rt.workspace.root,
      t: createTranslator('en'),
      bridge: createApproverBridge(),
      offers: createTrustOffers(),
      recompose: recompose ?? (() => Promise.reject(new Error('not used'))),
    });
  const build = async (): Promise<Runtime> => {
    const rt = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: createApproverBridge().approver,
      home: h.userHome,
    });
    live.push(rt);
    return rt;
  };

  it('status() lists the servers by name and state and never the command line', async () => {
    const rt = await build();
    const host = makeHost(rt);
    expect(await waitFor(() => host.status().mcp[0]?.state === 'ready')).toBe(true);
    const st = host.status();
    expect(st.mcp).toMatchObject([{ name: 'fake', state: 'ready', sandbox: expect.any(String) }]);
    const text = JSON.stringify(st);
    expect(text).not.toContain(process.execPath);
    expect(text).not.toContain(scratch);
    expect(text).not.toContain(tag);
  });

  it('without servers status().mcp is empty', async () => {
    writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), '', { mode: 0o600 });
    const host = makeHost(await build());
    expect(host.status().mcp).toEqual([]);
  });

  it('onMcp is told when a server changes state, and stops when it is stopped', async () => {
    const rt = await build();
    const host = makeHost(rt);
    let told = 0;
    const stop = host.onMcp!(() => {
      told++;
    });
    expect(await waitFor(() => host.status().mcp[0]?.state === 'ready')).toBe(true);
    expect(told).toBeGreaterThan(0);
    stop();
    const before = told;
    await rt.mcp?.stop();
    expect(told).toBe(before);
  });

  it('a warning that comes after the start (mcpReady, a tool blocked later) is told once, in order', async () => {
    const rt = await build();
    await rt.mcpReady;
    const listeners = new Set<(l: string) => void>();
    let finish: (w: string[]) => void = () => undefined;
    const stub = Object.create(rt) as Runtime;
    Object.assign(stub, {
      warnings: ['early'],
      mcpReady: new Promise<string[]>((r) => {
        finish = r;
      }),
      onMcpWarning: (cb: (l: string) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    const host = makeHost(stub);
    const got: string[] = [];
    host.onMcp!((e) => {
      if (e.warning !== undefined) got.push(e.warning);
    });
    // what compose does: the line is in `warnings`, then the listeners are told
    stub.warnings.push('late start problem');
    finish(['late start problem']);
    await waitFor(() => got.length === 1);
    expect(got).toEqual(['late start problem']);
    stub.warnings.push('tool blocked');
    for (const cb of listeners) cb('tool blocked');
    expect(got).toEqual(['late start problem', 'tool blocked']);
  });

  /** A runtime that is a stub over a real one: its warnings, its display and the listeners are the test's. */
  const stubOf = (rt: Runtime, lines: string[] = []) => {
    const listeners = new Set<(l: string) => void>();
    const stub = Object.create(rt) as Runtime;
    Object.assign(stub, {
      warnings: lines,
      display: { render: (t: string) => t.replace('SECRET', '***') },
      onMcpWarning: (cb: (l: string) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });
    return {
      stub,
      listeners,
      say: (l: string) => (stub.warnings.push(l), listeners.forEach((cb) => cb(l))),
    };
  };

  it('a late warning goes through the display of its runtime (the redactor)', async () => {
    const rt = await build();
    const a = stubOf(rt);
    const host = makeHost(a.stub);
    const got: string[] = [];
    host.onMcp!((e) => e.warning !== undefined && got.push(e.warning));
    a.say('a SECRET line');
    expect(got).toEqual(['a *** line']);
  });

  it('dispose lets go of the runtime and of every listener', async () => {
    const a = stubOf(await build());
    const host = makeHost(a.stub);
    const got: string[] = [];
    host.onMcp!((e) => e.warning !== undefined && got.push(e.warning));
    expect(a.listeners.size).toBe(1);
    host.dispose();
    expect(a.listeners.size).toBe(0);
    a.say('after the end');
    expect(got).toEqual([]);
  });

  it('after a new session or a trust change the events come from the new runtime only', async () => {
    for (const how of ['newSession', 'trust'] as const) {
      const real = await build();
      const old = stubOf(real, ['old start']);
      const next = stubOf(real, ['new start']);
      const host = createHost({
        rt: old.stub,
        version: '1',
        cwd: real.workspace.root,
        t: createTranslator('en'),
        bridge: createApproverBridge(),
        offers: {
          ...createTrustOffers(),
          list: () => [{ key: 'k', sha256: 'x' }] as never,
          clear: () => undefined,
        },
        recompose: () => Promise.resolve(next.stub),
      });
      Object.assign(old.stub, { trustStore: { trust: () => Promise.resolve() } });
      const got: string[] = [];
      host.onMcp!((e) => e.warning !== undefined && got.push(e.warning));
      const r = await (how === 'newSession' ? host.newSession() : host.trust());
      // what it already had is the caller's to show, and is not told again
      expect(r.warnings).toEqual(['new start']);
      old.say('from the old one');
      expect(old.listeners.size).toBe(0);
      next.say('from the new one');
      expect(got).toEqual(['from the new one']);
      // a line that arrived between the start and the answer is in neither
      expect(next.listeners.size).toBe(1);
    }
  });
});
