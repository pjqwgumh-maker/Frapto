// SPDX-License-Identifier: Apache-2.0
//
// The end of `main` stops the MCP servers even when `rt.dispose()` throws (a bug in one cleanup step must not leave a
// server running), and takes the signal handlers off either way.
import { killAllWith, writeFakeServer } from '@frapto/agent-core/mcp/testing';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Runtime } from './compose.ts';
import { main, type Io } from './main.ts';
import { startHarness, type Harness } from './testing.ts';

const seam = vi.hoisted(() => ({ throwInDispose: false, stops: 0, disposed: false }));
vi.mock('./compose.ts', async (orig) => {
  const real = await orig<typeof import('./compose.ts')>();
  return {
    ...real,
    compose: async (...a: Parameters<typeof real.compose>): Promise<Runtime> => {
      const rt = await real.compose(...a);
      const dispose = rt.dispose.bind(rt);
      const stop = rt.mcp?.stop.bind(rt.mcp);
      if (rt.mcp !== undefined && stop !== undefined)
        rt.mcp.stop = () => {
          if (seam.disposed) seam.stops++; // a stop that comes AFTER dispose finished (or threw): the one of main
          return stop();
        };
      rt.dispose = () => {
        try {
          dispose();
        } finally {
          seam.disposed = true;
        }
        if (seam.throwInDispose) throw new Error('dispose broke');
      };
      return rt;
    },
  };
});

class FakeProc extends EventEmitter {
  exit = (): void => undefined;
}
let h: Harness;
let scratch = '';
let tag = '';
beforeEach(async () => {
  seam.throwInDispose = false;
  seam.stops = 0;
  seam.disposed = false;
  h = await startHarness();
  tag = `frapto-maindispose-${process.pid}`;
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-maindispose-')));
  const script = writeFakeServer(join(scratch, 'bin'));
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(
    join(h.fraptoHome, 'config', 'cli.toml'),
    [
      '[mcp.servers.fake]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([script, 'mcp', JSON.stringify({ tools: [], tag })])}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
});
afterEach(async () => {
  killAllWith(tag);
  rmSync(scratch, { recursive: true, force: true });
  await h.cleanup();
});

function io(proc: FakeProc): Io {
  return {
    stdout: () => undefined,
    stderr: () => undefined,
    env: { ...h.env, LANG: 'C' },
    cwd: h.workspace,
    home: h.userHome,
    stdinIsTTY: true,
    proc,
  };
}

describe('main finally', () => {
  it('stops the servers once and removes the signal handlers after a normal end', async () => {
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    const proc = new FakeProc();
    expect(await main(['-p', 'go'], io(proc))).toBe(0);
    expect(seam.stops).toBe(1);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  }, 60_000);

  it('stops the servers and removes the handlers even when dispose throws', async () => {
    seam.throwInDispose = true;
    h.relay.script([{ kind: 'text', text: 'fine' }]);
    const proc = new FakeProc();
    await main(['-p', 'go'], io(proc)).catch(() => undefined);
    expect(seam.stops).toBe(1);
    expect(proc.listenerCount('SIGINT')).toBe(0);
  }, 60_000);
});
