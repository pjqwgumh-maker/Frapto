// SPDX-License-Identifier: Apache-2.0
//
// The lock file of a session: `<id>.lock` names the process that writes the session ("<pid> <start time>").
//
// This module imports nothing but node built-ins and uses no syntax that needs a compiler (no enums), so the
// multi-process test can run it with plain `node` (type stripping) in child processes.
//
// WHO HOLDS A LOCK. A lock is held when its process is alive AND is the process that wrote it: on Linux the
// start time from /proc is stored with the pid, so a pid that was handed to some other process later (reuse,
// or "frapto is PID 1 in a container that was restarted") does not keep a session shut for ever. A lock that
// names THIS process and is not held by a writer of ours is a leftover of an earlier life of the same pid and
// is stale. An empty or unreadable file is "being written" for a few seconds and garbage after that.
//
// TAKING OVER A STALE LOCK is the delicate part: two processes can both see the same stale lock, and deleting
// it by name is not safe (the second one would delete the FIRST one's fresh lock). So takeovers take turns:
// whoever wants to replace a stale lock first creates `<id>.lock.takeover` with O_EXCL (a short-lived guard,
// itself taken over only when it is clearly abandoned), looks at the lock AGAIN under the guard, and only then
// deletes it and creates its own. Nobody else deletes a lock that is not theirs, so what was stale when it was
// looked at under the guard is still the same stale file when it is deleted. A new lock is created with O_EXCL
// and checked once more after it exists, and the writer re-checks its lock before every record (`lockIsMine`),
// so even a broken guard (a crash in the middle of a takeover) costs a writer that stops, never two that write.

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeSync,
} from 'node:fs';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const NEW_LOCK_GRACE_MS = 5_000;
const ATTEMPTS = 200;
/** A takeover guard older than this was left by a process that died in the middle of a takeover. */
const GUARD_STALE_MS = 10_000;

const errno = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? 'unknown');

export interface LockHandle {
  path: string;
  ino: number;
  dev: number;
}

export type AcquireResult =
  { ok: true; lock: LockHandle } | { ok: false; code: 'in_use' | 'io'; message: string };

/** Locks this process holds (by path): a lock file naming our own pid that is not in here is a leftover. */
const HELD = new Set<string>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errno(e) === 'EPERM';
  }
}

/** Field 22 of /proc/<pid>/stat (the start time in clock ticks since boot), Linux only. */
function startTimeOf(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    const v = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return v !== undefined && /^\d{1,20}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** true: somebody alive holds it. */
function heldByLive(lockPath: string, text: string, mtimeMs: number): boolean {
  const m = /^(\d{1,10})(?: (\d{1,20}))?$/.exec(text.trim());
  if (m === null) return Date.now() - mtimeMs < NEW_LOCK_GRACE_MS; // being written right now, or garbage
  const pid = Number(m[1]);
  if (pid < 1) return false; // kill(0, 0) would signal our own process group
  if (pid === process.pid) return HELD.has(lockPath);
  if (!pidAlive(pid)) return false;
  const stored = m[2];
  const now = startTimeOf(pid);
  if (stored !== undefined && now !== undefined && stored !== now) return false; // the pid was reused
  return true;
}

type Seen =
  | { kind: 'gone' }
  | { kind: 'live' }
  | { kind: 'stale'; ino: number; dev: number }
  | { kind: 'refuse' };

function inspect(lockPath: string): Seen {
  let st;
  try {
    st = lstatSync(lockPath);
  } catch (e) {
    return errno(e) === 'ENOENT' ? { kind: 'gone' } : { kind: 'refuse' };
  }
  if (st.isDirectory()) return { kind: 'refuse' };
  // a link or a pipe is not a lock of ours: it is moved out of the way (never followed)
  if (!st.isFile()) return { kind: 'stale', ino: st.ino, dev: st.dev };
  let fd;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    return errno(e) === 'ENOENT' ? { kind: 'gone' } : { kind: 'refuse' };
  }
  try {
    const fst = fstatSync(fd);
    if (fst.ino !== st.ino || fst.dev !== st.dev) return { kind: 'gone' }; // replaced meanwhile: look again
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, 64, 0);
    return heldByLive(lockPath, buf.toString('utf8', 0, n), fst.mtimeMs)
      ? { kind: 'live' }
      : { kind: 'stale', ino: fst.ino, dev: fst.dev };
  } catch {
    return { kind: 'refuse' };
  } finally {
    closeSync(fd);
  }
}

function createLock(lockPath: string): LockHandle | undefined {
  const fd = openSync(
    lockPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
    0o600,
  );
  let ino: number;
  let dev: number;
  try {
    const start = startTimeOf(process.pid);
    writeSync(fd, start === undefined ? `${process.pid}\n` : `${process.pid} ${start}\n`);
    const st = fstatSync(fd);
    ino = st.ino;
    dev = st.dev;
  } finally {
    closeSync(fd);
  }
  // still there, and still the file we made? (a process that took over a "stale" lock may have moved it)
  try {
    const now = lstatSync(lockPath);
    if (now.ino !== ino || now.dev !== dev) return undefined;
  } catch {
    return undefined;
  }
  return { path: lockPath, ino, dev };
}

const inUse = (lockPath: string): AcquireResult => ({
  ok: false,
  code: 'in_use',
  message:
    'another frapto process is using this session. Close it first (or, if none is running, delete the ' +
    `file ${lockPath.slice(Math.max(lockPath.lastIndexOf('/'), lockPath.lastIndexOf('\\')) + 1)} in the sessions directory).`,
});

const nap = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Creates the takeover guard; false when somebody else holds it. */
function takeGuard(guard: string): boolean {
  try {
    closeSync(
      openSync(guard, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600),
    );
    return true;
  } catch (e) {
    if (errno(e) !== 'EEXIST') return false;
  }
  try {
    const st = lstatSync(guard);
    if (Date.now() - st.mtimeMs > GUARD_STALE_MS) unlinkSync(guard); // abandoned
  } catch {
    // gone meanwhile
  }
  return false;
}

export function acquireLock(lockPath: string): AcquireResult {
  const guard = `${lockPath}.takeover`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const lock = createLock(lockPath);
      if (lock !== undefined) {
        HELD.add(lockPath);
        return { ok: true, lock };
      }
      continue; // our new file was moved by somebody: start again
    } catch (e) {
      if (errno(e) !== 'EEXIST')
        return { ok: false, code: 'io', message: `cannot lock the session (${errno(e)})` };
    }
    const seen = inspect(lockPath);
    if (seen.kind === 'gone') continue;
    if (seen.kind === 'live') return inUse(lockPath);
    if (seen.kind === 'refuse')
      return {
        ok: false,
        code: 'io',
        message: 'the session lock cannot be inspected or is not a file; it was left alone',
      };
    // stale: replace it, one process at a time, looking at it again once the turn is ours
    if (!takeGuard(guard)) {
      nap(2);
      continue;
    }
    try {
      const again = inspect(lockPath);
      if (again.kind === 'stale') {
        try {
          unlinkSync(lockPath);
        } catch (e) {
          if (errno(e) !== 'ENOENT')
            return {
              ok: false,
              code: 'io',
              message: `cannot take over a stale lock (${errno(e)})`,
            };
        }
      }
    } finally {
      try {
        unlinkSync(guard);
      } catch {
        // debris at worst
      }
    }
  }
  return inUse(lockPath);
}

/** Removes the lock if it is still the file `lock` made. */
export function releaseLock(lock: LockHandle): void {
  HELD.delete(lock.path);
  if (!lockIsMine(lock)) return;
  try {
    unlinkSync(lock.path);
  } catch {
    // already gone
  }
}

/** Is the file at the lock's path still the one this process made? */
export function lockIsMine(lock: LockHandle): boolean {
  try {
    const st = lstatSync(lock.path);
    return st.isFile() && st.ino === lock.ino && st.dev === lock.dev;
  } catch {
    return false;
  }
}
