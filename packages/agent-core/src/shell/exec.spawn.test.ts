// SPDX-License-Identifier: Apache-2.0
//
// How execShell starts a process, checked at the `spawn` call itself (the real spawn still runs): argv instead
// of a string, no shell option, a new session, stdin closed, and no start at all for a signal that is already
// aborted. Kept apart from exec.test.ts because it replaces `node:child_process` for the whole file.

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const { execShell } = await import('./exec.js');

const posix = process.platform === 'linux';
const d = describe.skipIf(!posix);

let dir: string;
beforeEach(() => {
  spawnCalls.length = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-spawn-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = (command: string, signal = new AbortController().signal) => ({
  command,
  cwd: dir,
  timeoutMs: 5000,
  signal,
  env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
  maxCaptureBytes: 10_000,
  termGraceMs: 100,
});

d('execShell spawn call', () => {
  it('starts /bin/sh with an argv (the command is one element), no shell option, a new session, stdin closed', async () => {
    const cmd = 'echo "$(echo hi)"; echo $0';
    await execShell(base(cmd));
    expect(spawnCalls).toHaveLength(1);
    const c = spawnCalls[0];
    expect(c?.file).toBe('/bin/sh');
    expect(c?.argv).toEqual(['-c', '--', cmd]);
    expect(c?.options['shell']).toBe(false);
    expect(c?.options['detached']).toBe(true);
    expect(c?.options['stdio']).toEqual(['ignore', 'pipe', 'pipe']);
    expect(c?.options['cwd']).toBe(dir);
  });

  it('a signal that is already aborted starts no process at all', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await execShell(base('echo never', ac.signal));
    expect(r.aborted).toBe(true);
    expect(r.output).toBe('');
    expect(spawnCalls).toHaveLength(0);
  });

  it('invalid limits and an empty cwd start nothing either', async () => {
    await expect(execShell({ ...base('true'), timeoutMs: 0 })).rejects.toThrow(RangeError);
    await expect(execShell({ ...base('true'), cwd: '' })).rejects.toThrow();
    expect(spawnCalls).toHaveLength(0);
  });
});
