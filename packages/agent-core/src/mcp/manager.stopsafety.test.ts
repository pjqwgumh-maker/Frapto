// SPDX-License-Identifier: Apache-2.0
//
// stop() ends with a sweep of every process group this manager's owner started: the safety net for a launcher whose
// transport did not end its process. The sweep is a function of serverProcess.ts, watched here.
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createRedactor } from '../redact.js';

vi.mock('../shell/serverProcess.js', async (orig) => {
  const real = await orig<typeof import('../shell/serverProcess.js')>();
  return { ...real, killServerGroupsOf: vi.fn(real.killServerGroupsOf) };
});

import { killServerGroupsOf } from '../shell/serverProcess.js';
import { McpManager } from './manager.js';
import { scripted } from './manager.testkit.js';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-mcpsafe-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('McpManager.stop', () => {
  it('sweeps the process groups of its owner, after the servers were asked to end', async () => {
    const dataDir = join(base, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const owner = {};
    const s = scripted({});
    const m = new McpManager({
      servers: [
        {
          name: 'a',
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
        },
      ],
      requireSandbox: false,
      env: { PATH: '/usr/bin:/bin' },
      dataDir,
      projectRoot: base,
      sandbox: { status: { state: 'off' }, config: { mode: 'off' }, resolve: () => undefined },
      mark: 'ab'.repeat(16),
      owner,
      redact: createRedactor([]),
      reservedNames: new Set(),
      launch: s.launch,
      stopTimings: { graceMs: 1, termMs: 1 },
    });
    await m.start(new AbortController().signal);
    expect(killServerGroupsOf).not.toHaveBeenCalled();
    await m.stop();
    expect(killServerGroupsOf).toHaveBeenCalledWith(owner);
  });
});
