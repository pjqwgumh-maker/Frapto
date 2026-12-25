// SPDX-License-Identifier: Apache-2.0
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir, reapStaleTempDirs, removeTempDir } from './tempdirs';

const MARKER = '.frapto-testkit-owner';
const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sandbox(): string {
  const root = mkdtempSync(join(tmpdir(), 'testkit-reap-root-'));
  cleanup.push(root);
  return root;
}

/** A pid that is certainly not running: a child that has already exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  return r.pid;
}

function stale(root: string, name: string, pid: number | string, ageMs: number): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, MARKER), String(pid));
  writeFileSync(join(dir, 'file'), 'x');
  const t = new Date(Date.now() - ageMs);
  utimesSync(dir, t, t);
  return dir;
}

const HOUR = 60 * 60 * 1000;

describe('makeTempDir', () => {
  it('creates a private directory under the OS temp dir, marked with our pid', () => {
    const d = makeTempDir('frapto-testkit-t-');
    try {
      expect(d.startsWith(tmpdir())).toBe(true);
      expect(statSync(d).isDirectory()).toBe(true);
      if (process.platform !== 'win32') expect(statSync(d).mode & 0o777).toBe(0o700);
      expect(existsSync(join(d, MARKER))).toBe(true);
    } finally {
      removeTempDir(d);
    }
    expect(existsSync(d)).toBe(false);
  });
});

describe('reapStaleTempDirs', () => {
  it('removes old marked directories whose owner is gone, and only those', () => {
    const root = sandbox();
    const gone = stale(root, 'a-gone', deadPid(), 3 * HOUR);
    const young = stale(root, 'b-young', deadPid(), 60_000);
    const alive = stale(root, 'c-alive', process.pid, 3 * HOUR);
    const noMarker = join(root, 'd-foreign');
    mkdirSync(noMarker);
    const t = new Date(Date.now() - 3 * HOUR);
    utimesSync(noMarker, t, t);
    const garbage = stale(root, 'e-garbage', 'not-a-pid', 3 * HOUR);

    const reaped = reapStaleTempDirs({ root });
    expect(reaped).toEqual([gone]);
    expect(existsSync(gone)).toBe(false);
    for (const keep of [young, alive, noMarker, garbage]) expect(existsSync(keep)).toBe(true);
  });

  it('leaves unmarked entries alone even when they look like ours', () => {
    const root = sandbox();
    const d = join(root, 'frapto-testkit-looks-ours');
    mkdirSync(d);
    const t = new Date(Date.now() - 5 * HOUR);
    utimesSync(d, t, t);
    expect(reapStaleTempDirs({ root })).toEqual([]);
    expect(existsSync(d)).toBe(true);
  });

  it('does not follow a symlink planted in place of a directory', () => {
    const root = sandbox();
    const victim = mkdtempSync(join(tmpdir(), 'testkit-victim-'));
    cleanup.push(victim);
    writeFileSync(join(victim, MARKER), String(deadPid()));
    writeFileSync(join(victim, 'precious'), 'keep');
    const link = join(root, 'link');
    symlinkSync(victim, link, 'dir');
    expect(reapStaleTempDirs({ root, now: Date.now() + 5 * HOUR })).toEqual([]);
    expect(existsSync(join(victim, 'precious'))).toBe(true);
    expect(existsSync(link)).toBe(true);
  });
});
