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
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { RELAY_PID_FILE, makeTempDir, reapStaleTempDirs, removeTempDir } from './tempdirs';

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

/** Writing a file into a directory refreshes its mtime; make it old again. */
function age(dir: string) {
  const t = new Date(Date.now() - 3 * HOUR);
  utimesSync(dir, t, t);
}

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

describe('reapStaleTempDirs never kills a process it did not start', () => {
  const kids: ChildProcess[] = [];
  afterEach(() => {
    for (const k of kids.splice(0)) k.kill('SIGKILL');
  });

  /** A live process that is not a relay, with a stale directory whose pid file points at it. */
  function unrelated(pidFile: (pid: number, dir: string) => string) {
    const root = sandbox();
    const kid = spawn('sleep', ['60'], { stdio: 'ignore' });
    kids.push(kid);
    const dir = stale(root, 'x-stale', deadPid(), 3 * HOUR);
    writeFileSync(join(dir, RELAY_PID_FILE), pidFile(kid.pid!, dir));
    age(dir);
    return { root, dir, kid };
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const lstart = (pid: number) =>
    execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();

  for (const procfs of [true, false]) {
    const via = procfs ? 'with /proc' : 'with the ps fallback';

    it(`removes the directory but leaves a live unrelated process alone (${via}); legacy plain-pid file`, () => {
      const { root, dir, kid } = unrelated((pid) => String(pid));
      expect(reapStaleTempDirs({ root, procfs })).toEqual([dir]);
      expect(alive(kid.pid!)).toBe(true);
    });

    it(`leaves it alone when the recorded start time does not match (${via})`, () => {
      const { root, dir, kid } = unrelated((pid) =>
        JSON.stringify({ pid, bin: 'sleep', start: 'Thu Jan  1 00:00:00 1970' }),
      );
      expect(reapStaleTempDirs({ root, procfs })).toEqual([dir]);
      expect(alive(kid.pid!)).toBe(true);
    });

    it(`leaves it alone when it merely has "frapto-relay" in its arguments (${via})`, () => {
      const root = sandbox();
      const kid = spawn('sleep', ['60', 'frapto-relay'], { stdio: 'ignore' });
      kids.push(kid);
      const dir = stale(root, 'y-stale', deadPid(), 3 * HOUR);
      writeFileSync(
        join(dir, RELAY_PID_FILE),
        JSON.stringify({ pid: kid.pid, bin: '/x/frapto-relay' }),
      );
      age(dir);
      expect(reapStaleTempDirs({ root, procfs })).toEqual([dir]);
      expect(alive(kid.pid!)).toBe(true);
    });
  }

  it('the fallback does kill a process whose pid, start time and binary all match the record', async () => {
    const { root, dir, kid } = unrelated((pid) =>
      JSON.stringify({ pid, bin: 'sleep', start: lstart(pid) }),
    );
    expect(reapStaleTempDirs({ root, procfs: false })).toEqual([dir]);
    await new Promise((r) => kid.once('exit', r));
    expect(alive(kid.pid!)).toBe(false);
  });

  it('with /proc, a process is killed only if its environment says FRAPTO_HOME is this directory', async () => {
    const root = sandbox();
    const dir = stale(root, 'z-stale', deadPid(), 3 * HOUR);
    const kid = spawn('sleep', ['60'], {
      stdio: 'ignore',
      env: { PATH: process.env['PATH'] ?? '', FRAPTO_HOME: join(dir, 'home') },
    });
    kids.push(kid);
    writeFileSync(join(dir, RELAY_PID_FILE), JSON.stringify({ pid: kid.pid, bin: 'sleep' }));
    age(dir);
    expect(reapStaleTempDirs({ root })).toEqual([dir]);
    await new Promise((r) => kid.once('exit', r));
    expect(alive(kid.pid!)).toBe(false);
  });
});
