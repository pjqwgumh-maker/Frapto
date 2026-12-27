// SPDX-License-Identifier: Apache-2.0
//
// How spawnServer starts a process, checked at the `spawn` call itself (the real spawn still runs): an argv and no
// shell, a new session, three pipes, the mark added after the env it was given. Kept apart because it replaces
// `node:child_process` for the whole file.

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFakeServer } from '../mcp/fakeServer.js';
import { newChildMark } from './marker.js';

const spawnCalls: { file: string; argv: readonly string[]; options: Record<string, unknown> }[] =
  [];

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: ((file: string, argv: readonly string[], options: Record<string, unknown>) => {
      spawnCalls.push({ file, argv: [...argv], options: { ...options } });
      return (real.spawn as (...a: unknown[]) => unknown)(file, argv, options);
    }) as typeof real.spawn,
  };
});

const { spawnServer, killActiveServerGroups } = await import('./serverProcess.js');

let dir: string;
beforeEach(() => {
  spawnCalls.length = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-srvspawn-')));
});
afterEach(() => {
  killActiveServerGroups();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('spawnServer spawn call', () => {
  it('starts the command with an argv, no shell, a new session, three pipes and no console window', async () => {
    const script = writeFakeServer(join(dir, 'bin'));
    const mark = newChildMark();
    const args = [script, 'polite', '$(x) ; y'];
    const s = spawnServer({
      name: 'x',
      command: process.execPath,
      args,
      cwd: dir,
      env: { PATH: '/usr/bin:/bin', KEEP: '1', FRAPTO_CHILD_MARK: 'forged' },
      sandbox: undefined,
      mark,
    });
    expect(spawnCalls).toHaveLength(1);
    const c = spawnCalls[0];
    expect(c?.file).toBe(process.execPath);
    expect(c?.argv).toEqual(args);
    expect(c?.options['shell']).toBe(false);
    expect(c?.options['detached']).toBe(true);
    expect(c?.options['windowsHide']).toBe(true);
    expect(c?.options['stdio']).toEqual(['pipe', 'pipe', 'pipe']);
    expect(c?.options['cwd']).toBe(dir);
    expect(c?.options['env']).toEqual({
      PATH: '/usr/bin:/bin',
      KEEP: '1',
      FRAPTO_CHILD_MARK: mark,
    });
    await s.stop({ graceMs: 2000, termMs: 2000 });
  });

  it('nothing is spawned for options that are refused before the start', () => {
    expect(() =>
      spawnServer({
        name: 'x',
        command: '',
        args: [],
        cwd: dir,
        env: {},
        sandbox: undefined,
        mark: newChildMark(),
      }),
    ).toThrow();
    expect(() =>
      spawnServer({
        name: 'x',
        command: '/bin/true',
        args: ['a\0b'],
        cwd: dir,
        env: {},
        sandbox: undefined,
        mark: newChildMark(),
      }),
    ).toThrow();
    expect(() =>
      spawnServer({
        name: 'x',
        command: '/bin/true',
        args: [],
        cwd: 'relative',
        env: {},
        sandbox: undefined,
        mark: newChildMark(),
      }),
    ).toThrow();
    expect(spawnCalls).toHaveLength(0);
  });
});
