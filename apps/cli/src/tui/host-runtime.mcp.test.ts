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
