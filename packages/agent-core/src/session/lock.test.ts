// SPDX-License-Identifier: Apache-2.0
//
// The session lock, on a real file system and with real processes: when a lock is left behind by a process that
// is gone and several terminals open the session at once, exactly one of them gets it.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, lockIsMine, releaseLock } from './lock.js';

const posix = process.platform !== 'win32';
const hasProc = process.platform === 'linux' && existsSync('/proc/self/stat');

let dir: string;
let lockPath: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-lock-')));
  lockPath = join(dir, 's_aaaaaaaaaaaaaaaa.lock');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deadPid = (): number => spawnSync(process.execPath, ['-e', '0']).pid!;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The start time field of /proc/<pid>/stat, the way the lock reads it. */
function startOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]!;
}

// A child process: waits for the go file of each round, then tries to take the lock at the agreed millisecond.
const CHILD = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const [, , lockModule, dir, idx, rounds, n] = process.argv;
const { acquireLock, releaseLock } = await import(lockModule);
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockPath = dir + '/s.lock';
const deadline = Date.now() + 40000;
for (let k = 0; k < Number(rounds); k++) {
  while (!existsSync(dir + '/go.' + k)) {
    if (Date.now() > deadline) process.exit(3);
    nap(1);
  }
  const t = Number(readFileSync(dir + '/go.' + k, 'utf8'));
  while (Date.now() < t) { /* spin to the agreed instant */ }
  const r = acquireLock(lockPath);
  writeFileSync(dir + '/res.' + k + '.' + idx, r.ok ? 'won' : r.code);
  if (r.ok) {
    // keep it until everybody has tried, so that a second holder cannot hide behind a quick release
    while (readdirSync(dir).filter((f) => f.startsWith('res.' + k + '.')).length < Number(n)) {
      if (Date.now() > deadline) process.exit(4);
      nap(1);
    }
    releaseLock(r.lock);
  }
  writeFileSync(dir + '/rel.' + k + '.' + idx, '');
}
`;

describe('lock: several processes, one stale lock', () => {
  it.skipIf(!posix)(
    'exactly one of 6 processes gets a lock left by a dead process, in each of 12 rounds',
    async () => {
      const N = 6;
      const ROUNDS = 12;
      const work = join(dir, 'race');
      mkdirSync(work);
      const childFile = join(work, 'child.mjs');
      writeFileSync(childFile, CHILD);
      const mod = new URL('./lock.ts', import.meta.url).href;
      const kids: ChildProcess[] = [];
      const exits: Promise<number | null>[] = [];
      const errors: string[] = [];
      try {
        for (let i = 0; i < N; i++) {
          const c = spawn(
            process.execPath,
            [
              '--experimental-strip-types',
              '--no-warnings',
              childFile,
              mod,
              work,
              String(i),
              String(ROUNDS),
              String(N),
            ],
            { stdio: ['ignore', 'ignore', 'pipe'] },
          );
          c.stderr!.on('data', (d: Buffer) => errors.push(String(d)));
          kids.push(c);
          exits.push(new Promise((res) => c.on('exit', (code) => res(code))));
        }
        const dead = deadPid();
        const holders: number[] = [];
        for (let k = 0; k < ROUNDS; k++) {
          writeFileSync(join(work, 's.lock'), `${dead}\n`);
          writeFileSync(join(work, `go.${k}.tmp`), String(Date.now() + 150));
          renameSync(join(work, `go.${k}.tmp`), join(work, `go.${k}`));
          const until = Date.now() + 20_000;
          const names = (): string[] => readdirSync(work);
          while (names().filter((f) => f.startsWith(`rel.${k}.`)).length < N) {
            if (Date.now() > until)
              throw new Error(`round ${k} did not finish: ${errors.join('')}`);
            await sleep(5);
          }
          const won = names()
            .filter((f) => f.startsWith(`res.${k}.`))
            .filter((f) => readFileSync(join(work, f), 'utf8') === 'won').length;
          holders.push(won);
        }
        expect(await Promise.all(exits)).toEqual(new Array(N).fill(0));
        expect(holders).toEqual(new Array(ROUNDS).fill(1));
        // nobody left debris behind next to the lock
        expect(readdirSync(work).filter((f) => f.includes('.takeover'))).toEqual([]);
      } finally {
        for (const c of kids) if (c.exitCode === null) c.kill('SIGKILL');
      }
    },
    90_000,
  );
});

describe('lock: who holds it', () => {
  it.skipIf(!posix)('a lock of a dead process is taken over; a live holder keeps it', () => {
    writeFileSync(lockPath, `${deadPid()}\n`);
    const a = acquireLock(lockPath);
    expect(a.ok).toBe(true);
    const b = acquireLock(lockPath);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.code).toBe('in_use');
    if (a.ok) releaseLock(a.lock);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.skipIf(!posix)(
    'a lock that names this very process, with no writer of ours holding it, is stale (frapto as PID 1 after a restart)',
    () => {
      writeFileSync(lockPath, `${process.pid}\n`);
      const a = acquireLock(lockPath);
      expect(a.ok).toBe(true);
      if (a.ok) releaseLock(a.lock);
    },
  );

  it.skipIf(!posix)('a pid that cannot be a process (0, huge) is not alive', () => {
    for (const text of ['0\n', '0 5\n']) {
      writeFileSync(lockPath, text);
      const a = acquireLock(lockPath);
      expect(a.ok, text).toBe(true);
      if (a.ok) releaseLock(a.lock);
    }
  });

  it.skipIf(!hasProc)(
    'a live pid with a different start time is a reused pid: the lock is stale; with the same start time it is held',
    () => {
      const ppid = process.ppid;
      writeFileSync(lockPath, `${ppid} ${startOf(ppid)}\n`);
      const held = acquireLock(lockPath);
      expect(held.ok).toBe(false);
      writeFileSync(lockPath, `${ppid} ${BigInt(startOf(ppid)) + 1n}\n`);
      const reused = acquireLock(lockPath);
      expect(reused.ok).toBe(true);
      if (reused.ok) releaseLock(reused.lock);
    },
  );

  it.skipIf(!posix)(
    'an empty lock file is "being written" for a few seconds, then it is garbage and is taken over',
    () => {
      writeFileSync(lockPath, '');
      expect(acquireLock(lockPath).ok).toBe(false);
      const old = new Date(Date.now() - 60_000);
      utimesSync(lockPath, old, old);
      const a = acquireLock(lockPath);
      expect(a.ok).toBe(true);
      if (a.ok) releaseLock(a.lock);
    },
  );

  it.skipIf(!posix)('text that is not a pid is garbage once it is old', () => {
    writeFileSync(lockPath, '12345678901234567890\n');
    expect(acquireLock(lockPath).ok).toBe(false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    expect(acquireLock(lockPath).ok).toBe(true);
  });
});

describe('lock: release and identity', () => {
  it.skipIf(!posix)('release removes our lock, and only ours', () => {
    const a = acquireLock(lockPath);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(lockIsMine(a.lock)).toBe(true);
    // somebody replaced the file (another process, another inode): it is not ours to delete. (A second name
    // for the old file keeps its inode number from being handed to the new file at once.)
    const keep = join(dir, 'keep-1');
    linkSync(lockPath, keep);
    unlinkSync(lockPath);
    writeFileSync(lockPath, `${process.ppid}\n`);
    expect(lockIsMine(a.lock)).toBe(false);
    releaseLock(a.lock);
    expect(readFileSync(lockPath, 'utf8')).toBe(`${process.ppid}\n`);
    // the same text with our pid, but not the file we made
    unlinkSync(lockPath);
    writeFileSync(lockPath, 'x');
    unlinkSync(lockPath);
    writeFileSync(lockPath, `${process.pid}\n`);
    releaseLock(a.lock);
    expect(existsSync(lockPath)).toBe(true);
  });

  it.skipIf(!posix)(
    'a lock that was deleted is not ours any more, and releasing it is quiet',
    () => {
      const a = acquireLock(lockPath);
      expect(a.ok).toBe(true);
      if (!a.ok) return;
      unlinkSync(lockPath);
      expect(lockIsMine(a.lock)).toBe(false);
      expect(() => releaseLock(a.lock)).not.toThrow();
    },
  );

  it.skipIf(!posix)(
    'takeover leaves no debris and works for a lock that is a symlink or a directory',
    () => {
      const victim = join(dir, 'victim.txt');
      writeFileSync(victim, 'keep');
      symlinkSync(victim, lockPath);
      const a = acquireLock(lockPath);
      expect(a.ok).toBe(true);
      expect(readFileSync(victim, 'utf8')).toBe('keep');
      if (a.ok) releaseLock(a.lock);
      mkdirSync(lockPath);
      const b = acquireLock(lockPath);
      // a directory cannot be renamed over by a file: it is refused, not followed
      expect(b.ok).toBe(false);
      expect(readdirSync(dir).filter((f) => f.includes('.takeover'))).toEqual([]);
    },
  );
});
