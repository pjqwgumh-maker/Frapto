// SPDX-License-Identifier: Apache-2.0
//
// Lines that no behaviour test can tell from their absence (the abort path and dispose both stop shell groups
// already): pinned here by watching the call itself.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@frapto/agent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@frapto/agent-core')>();
  return { ...actual, killActiveShellGroups: vi.fn(actual.killActiveShellGroups) };
});

import { killActiveShellGroups } from '@frapto/agent-core';
import { compose, type Runtime } from './compose.ts';
import { EXIT } from './exit.ts';
import { main } from './main.ts';
import { createDenyAllApprover } from './modes/print.ts';
import { startHarness, type Harness } from './testing.ts';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
  vi.mocked(killActiveShellGroups).mockClear();
});
afterEach(async () => {
  await h.cleanup();
});

describe('dispose', () => {
  it('closes the session and the journal once, stops shell groups once, however often it is called', async () => {
    const rt: Runtime = await compose({
      args: h.args(),
      env: h.env,
      cwd: h.workspace,
      version: '1',
      approver: createDenyAllApprover(),
      home: h.userHome,
    });
    const closeSession = vi.spyOn(rt.session!, 'close');
    rt.dispose();
    rt.dispose();
    rt.dispose();
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(killActiveShellGroups).toHaveBeenCalledTimes(1);
  });
});

describe('the stop signals', () => {
  it('stop shell groups at once (before the run has unwound), for each of the three signals', async () => {
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      vi.mocked(killActiveShellGroups).mockClear();
      h.relay.script([{ kind: 'hang' }]);
      const proc = Object.assign(new EventEmitter(), { exit: () => undefined });
      const running = main(['-p', 'x'], {
        stdout: () => undefined,
        stderr: () => undefined,
        env: { ...h.env },
        cwd: h.workspace,
        home: h.userHome,
        stdinIsTTY: true,
        proc,
      });
      await expect.poll(() => h.relay.requests.length, { timeout: 8000 }).toBeGreaterThan(0);
      vi.mocked(killActiveShellGroups).mockClear();
      proc.emit(sig);
      // synchronously, in the handler: not only later through abort / dispose
      expect(killActiveShellGroups).toHaveBeenCalledTimes(1);
      expect(await running).not.toBe(EXIT.ok);
      h.relay.requests.length = 0;
    }
  });
});
