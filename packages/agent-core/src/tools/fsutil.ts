// SPDX-License-Identifier: Apache-2.0
//
// File helpers for the file tools: a crash-safe write, and an open that refuses anything that is not a plain
// file. Both take a REAL path (what `Workspace.resolve` returns in `real`) and re-check it at the moment of use.
//
// What is and is not defended against (see also the header of workspace.ts):
//   * The last component is never followed: reads open with O_NOFOLLOW, writes replace the name with `rename`,
//     which does not follow a symlink either. A file swapped for a symlink between the check and the use is
//     refused or replaced, never written through.
//   * An intermediate directory swapped for a symlink between the check and the use: on Linux the opened
//     descriptor's own path is read back from /proc/self/fd and compared with the path that was asked for, so a
//     read is refused before a byte is returned. Elsewhere only the O_NOFOLLOW protection remains (Node has no
//     openat2 / RESOLVE_NO_SYMLINKS), and the residual race is the window between `resolve` and the open.
//   * Writes: the temp file is created next to the target, so a directory that was swapped in the meantime makes
//     the final `rename` fail (the temp name is random and exists only in the original directory).
//   * Writes with an expectation (`expect`): just before the commit the target is looked at again. A file that was
//     there must still be the same one (device, inode, size, mtime and ctime to the nanosecond); a file that was
//     absent is created with link(2), which fails with EEXIST instead of replacing what somebody created since.
//     What is left is the time between that last look and the rename itself (two system calls, microseconds on a
//     quiet disk but not "never": a loaded machine can be descheduled right there). A writer that saves in that
//     gap loses its data to the rename; there is no lock to take (editors, git and shells do not use one).

import { constants as fsc } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { link, lstat, open, readdir, readlink, realpath, rename, unlink } from 'node:fs/promises';
import type { BigIntStats, Stats } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';

/** The path is a directory, FIFO, socket, device ... : something the tool must not open. */
export class NotRegularFileError extends Error {
  readonly code = 'not_regular_file';
  readonly kind: string;
  constructor(kind: string) {
    super(`not a regular file (${kind})`);
    this.name = 'NotRegularFileError';
    this.kind = kind;
  }
}

/** The path no longer names what `resolve` saw (a symlink took its place, or a directory above it did). */
export class PathChangedError extends Error {
  readonly code = 'path_changed';
  constructor(message: string) {
    super(message);
    this.name = 'PathChangedError';
  }
}

const FS_MESSAGES: Record<string, string> = {
  ENOENT: 'the file or directory does not exist',
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  EISDIR: 'it is a directory',
  ENOTDIR: 'a parent of the path is not a directory',
  ELOOP: 'too many levels of symbolic links',
  ENAMETOOLONG: 'a path component is too long',
  ENOSPC: 'no space left on the device',
  EROFS: 'the file system is read-only',
  EBUSY: 'the file is busy (mounted or in use)',
  EMFILE: 'too many open files',
  ENFILE: 'too many open files',
  EXDEV: 'the path crosses file systems',
  EEXIST: 'the file already exists',
  EIO: 'input/output error',
};

/**
 * A fixed sentence for a file system error, from its code alone. Node's own messages contain the absolute path
 * ("ENOENT: no such file or directory, open '/real/path'"), which can reveal where a symlink points; tool results go
 * to the model, so tools say this instead. Anything without a string `code` becomes a generic sentence.
 */
export function describeFsError(e: unknown): string {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== 'string') return 'file system error';
  return FS_MESSAGES[code] ?? `file system error (${code})`;
}

/** An fs failure reduced to its code and a fixed sentence (no path). */
export class FsError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(describeFsError({ code }));
    this.name = 'FsError';
    this.code = code;
  }
}

/** Our own errors and programming errors pass; a system error (code `E...`) loses its path. */
function pathless(e: unknown): unknown {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return new FsError(code);
  return e;
}

function kindOf(st: Stats): string {
  if (st.isDirectory()) return 'directory';
  if (st.isFIFO()) return 'fifo';
  if (st.isSocket()) return 'socket';
  if (st.isCharacterDevice()) return 'character device';
  if (st.isBlockDevice()) return 'block device';
  if (st.isSymbolicLink()) return 'symbolic link';
  return 'special file';
}

/**
 * The path the kernel says an open descriptor lives at, or undefined where that cannot be known (not Linux, or no
 * /proc). A file that was unlinked since it was opened is reported with a " (deleted)" suffix, which never equals
 * a path that was asked for.
 */
async function pathOfFd(fd: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    return await readlink(`/proc/self/fd/${fd}`);
  } catch {
    return undefined;
  }
}

export function isProbablyBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Open an existing regular file for reading. Refuses (without opening, so without blocking) a FIFO, socket,
 * device or directory, refuses a symlink at the last component, and on Linux refuses a descriptor that does not
 * live at `realPath` (an intermediate directory was swapped). The caller closes the handle.
 *
 * `stat.nlink` is returned so that a caller that cares about hard links can see them.
 */
export async function openRegularRead(
  realPath: string,
): Promise<{ handle: FileHandle; stat: Stats }> {
  try {
    return await openRegularReadUnsafe(realPath);
  } catch (e) {
    throw pathless(e);
  }
}

async function openRegularReadUnsafe(
  realPath: string,
): Promise<{ handle: FileHandle; stat: Stats }> {
  if (!isAbsolute(realPath)) throw new Error('openRegularRead needs an absolute path');
  const pre = await lstat(realPath);
  if (pre.isSymbolicLink()) throw new PathChangedError('the path is a symbolic link now');
  if (!pre.isFile()) throw new NotRegularFileError(kindOf(pre));
  // O_NONBLOCK: a FIFO that slipped in between lstat and open must not make open() wait for a writer.
  const flags = fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0);
  const handle = await open(realPath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new NotRegularFileError(kindOf(stat));
    if (stat.ino !== pre.ino || stat.dev !== pre.dev)
      throw new PathChangedError('the file was replaced');
    const where = await pathOfFd(handle.fd);
    if (where !== undefined) {
      if (where !== realPath) throw new PathChangedError('the file is not where its path says');
    } else {
      // No /proc: narrow the window as far as plain system calls allow. A directory swapped for a symlink BEFORE
      // the lstat above passes the dev/ino comparison (both follow it), but not these two: the canonical path of
      // what was opened must still be the path asked for, and the name must still lead to the same inode.
      if (!sameDirectory(await realpath(realPath), realPath))
        throw new PathChangedError('the file is not where its path says');
      const again = await lstat(realPath);
      if (again.ino !== stat.ino || again.dev !== stat.dev)
        throw new PathChangedError('the file was replaced');
    }
    return { handle, stat };
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

/** What a file looked like when it was read: enough to notice that it was written, replaced or touched since. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export function identityOf(st: BigIntStats): FileIdentity {
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

const TEMP_NAME = /^\.frapto-[0-9a-f]{16}\.tmp$/;

/** True for the name of a temp file `atomicWrite` makes (what a crash between its creation and the rename leaves). */
export function isFraptoTempName(name: string): boolean {
  return TEMP_NAME.test(name);
}

/** A temp file younger than this may belong to a write in progress. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Remove the unfinished temp files `atomicWrite` left in `dir` (a crash or a power loss between the creation of
 * the temp file and its rename): regular files with exactly our name pattern that were last written more than
 * an hour ago. Never throws; returns how many were removed.
 */
export async function sweepStaleTemps(dir: string, olderThanMs = STALE_TEMP_MS): Promise<number> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter(isFraptoTempName);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const p = join(dir, name);
    try {
      const st = await lstat(p);
      if (!st.isFile() || Date.now() - st.mtimeMs < olderThanMs) continue;
      await unlink(p);
      removed++;
    } catch {
      /* gone, or not ours to remove */
    }
  }
  return removed;
}

/**
 * Write `data` to `realPath` so that a reader sees the old file or the new one, never half: a 0600 temp file in
 * the same directory, fsync, rename. The mode of the result is `mode` when given, else the mode of the file it
 * replaces, else `0666 & ~umask` like any other new file (only the permission bits: setuid / setgid / sticky are
 * never set, and an explicit `mode` is used as given, the umask does not filter it). A hard link is not
 * written through: the name gets a new file and the other names keep the old content.
 *
 * `realPath` must be a real path (what `Workspace.resolve` returned). The target must be absent or a regular
 * file; a symlink there is refused. Throws; on any failure the temp file is removed and the target is untouched.
 * A read-only (0444) target IS replaced (rename needs the directory's permission, not the file's): callers that want
 * the read-only bit to count must check it. Ownership, ACLs and xattrs of the old file are not carried over. Errors
 * from the system carry a code and a fixed sentence, never the path (`FsError`).
 */
export async function atomicWrite(
  realPath: string,
  data: Uint8Array | string,
  mode?: number,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  try {
    await atomicWriteUnsafe(realPath, data, mode, opts);
  } catch (e) {
    throw pathless(e);
  }
}

export interface AtomicWriteOptions {
  umask?: number;
  /**
   * What the caller saw at the target: `'absent'` (create it, never replace what is there: EEXIST becomes a
   * `PathChangedError`) or the identity of the file it read (refuse when the file is not that one any more).
   * Without it the target is replaced whatever it is.
   */
  expect?: 'absent' | FileIdentity;
  /** Called after the temp file is complete and before the commit. For tests: it is where a race is staged. */
  beforeCommit?: () => void | Promise<void>;
}

const CREATED_BY_OTHER = 'the file was created by someone else while this write was being made';
const CHANGED_BY_OTHER = 'the file was changed by someone else while this write was being made';

async function atomicWriteUnsafe(
  realPath: string,
  data: Uint8Array | string,
  mode: number | undefined,
  opts: AtomicWriteOptions,
): Promise<void> {
  if (!isAbsolute(realPath)) throw new Error('atomicWrite needs an absolute path');
  if (realPath.includes('\0')) throw new Error('path contains a NUL byte');
  if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
    throw new TypeError('atomicWrite writes a string or bytes');
  }

  let existingMode: number | undefined;
  try {
    const st = await lstat(realPath);
    if (st.isSymbolicLink()) throw new PathChangedError('the target is a symbolic link now');
    if (!st.isFile()) throw new NotRegularFileError(kindOf(st));
    existingMode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (opts.expect === 'absent' && existingMode !== undefined)
    throw new PathChangedError(CREATED_BY_OTHER);
  if (opts.expect !== undefined && opts.expect !== 'absent' && existingMode === undefined) {
    throw new PathChangedError(CHANGED_BY_OTHER);
  }
  const umask = opts.umask ?? (process.platform === 'win32' ? 0o022 : process.umask());
  const finalMode = (mode ?? existingMode ?? 0o666 & ~umask) & 0o777;

  const dir = dirname(realPath);
  // The name is short and random whatever the target's name is (255-byte limit), and starts with a dot.
  const tmp = join(dir, `.frapto-${randomBytes(8).toString('hex')}.tmp`);
  let handle: FileHandle | undefined;
  let tmpActual = tmp;
  try {
    handle = await open(
      tmp,
      fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0),
      0o600,
    );
    const where = await pathOfFd(handle.fd);
    if (where !== undefined) {
      tmpActual = where;
      if (where !== tmp) throw new PathChangedError('the directory is not where its path says');
    } else if (!sameDirectory(await realpath(dir), dir)) {
      // No /proc: compare after the fact. Racy (a swap right after this still lands in the swapped directory),
      // but a swap that happened before the temp file was created is caught.
      throw new PathChangedError('the directory is not where its path says');
    }
    await handle.writeFile(data);
    if (process.platform !== 'win32') await handle.chmod(finalMode);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await opts.beforeCommit?.();
    await commit(tmp, realPath, opts.expect);
  } catch (e) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(tmpActual).catch(() => undefined);
    if (tmpActual !== tmp) await unlink(tmp).catch(() => undefined);
    throw e;
  }
  await syncDir(dir);
}

/** Put the finished temp file in place of (or at) the target, as far as `expect` allows. */
async function commit(
  tmp: string,
  realPath: string,
  expect: 'absent' | FileIdentity | undefined,
): Promise<void> {
  if (expect === 'absent') {
    try {
      await link(tmp, realPath); // EEXIST when somebody created the name since: nothing is replaced
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new PathChangedError(CREATED_BY_OTHER);
      // a file system without hard links (FAT, some network shares): look, then rename; the gap is a little wider
      if (code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EOPNOTSUPP' && code !== 'ENOTSUP')
        throw e;
      try {
        await lstat(realPath);
        throw new PathChangedError(CREATED_BY_OTHER);
      } catch (e2) {
        if (e2 instanceof PathChangedError) throw e2;
        if ((e2 as NodeJS.ErrnoException).code !== 'ENOENT') throw e2;
      }
      await rename(tmp, realPath);
      return;
    }
    // the target name has the data now: the temp name goes away (a failure here only leaves a stale temp name)
    await unlink(tmp).catch(() => undefined);
    return;
  }
  if (expect !== undefined) {
    let now: BigIntStats;
    try {
      now = await lstat(realPath, { bigint: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        throw new PathChangedError(CHANGED_BY_OTHER);
      throw e;
    }
    if (!now.isFile() || !sameIdentity(identityOf(now), expect)) {
      throw new PathChangedError(CHANGED_BY_OTHER);
    }
  }
  await rename(tmp, realPath);
}

function sameDirectory(a: string, b: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/** Best effort: make the rename itself durable. Not supported everywhere, and never a reason to fail the write. */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const h = await open(dir, fsc.O_RDONLY);
    try {
      await h.sync();
    } finally {
      await h.close();
    }
  } catch {
    /* some file systems refuse fsync on a directory */
  }
}
