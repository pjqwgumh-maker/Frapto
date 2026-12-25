// SPDX-License-Identifier: Apache-2.0
//
// The file journal behind `/undo`: per turn, a copy of every file the file tools were about to change.
//
// WHAT IS COVERED, AND WHAT IS NOT (said plainly, the UI repeats it)
//   * Covered: what `write_file` / `edit_file` change inside the workspace: the bytes and the permission bits of a
//     file that existed, the existence of a file that did not, and the directories the tools created for it.
//   * NOT covered: what `run_command` does. A shell command can change anything, and a snapshot of "the whole
//     workspace" would copy secrets and gigabytes. The journal only records THAT a shell ran in the turn
//     (`UndoReport.shellRan`), so the screen can say "the commands of this turn cannot be undone". If a command
//     changed a file before a file tool changed it in the same turn, that earlier change is part of the "before"
//     state and is not reverted either.
//   * NOT covered: writes outside the workspace (the permission engine asks for them, a person agreed). They are
//     listed (`UndoReport.outside`) and never touched: restoring outside the workspace is exactly what a tampered
//     journal would ask for. Not restored either: ownership, ACLs, extended attributes, and the modification time
//     (a restored file gets the time of the restore, deliberately: build tools must see it as changed).
//   * One step is one TURN. There is no redo: the copies of an undone turn are deleted.
//
// WHERE IT LIVES
//   `<data>/checkpoints/<projectHash>/<sessionId>/<turn>/manifest.json` and `<n>.bak`, directories 0700, files
//   0600, OUTSIDE the workspace (the Frapto data tree is a protected location for the file tools). The copies are
//   byte-exact, so they may contain secrets: they are never printed, never sent to the model (a report holds paths
//   and counts only), and every error message here is a fixed sentence without a path or content. Bounded:
//   10 MiB per file, 300 files and 64 MiB per turn, the newest 100 turns of a session; sessions older than 30
//   days (and all but the newest 100 sessions of a project) are deleted when a journal is opened.
//
// FAIL CLOSED
//   `beforeWrite` copies the file and writes the manifest BEFORE the tool writes (a failure throws, and the tool
//   does not write); a turn that cannot be journaled does not start (`beginTurn` throws, the loop reports
//   `hook_failed`). The manifest is replaced atomically (temp file, fsync, rename), so a crash leaves the old or
//   the new one. An entry whose write was announced but never confirmed is `pending`: undo treats the file as the
//   user's unless it is still exactly the original.
//
// UNDO
//   Per file, in this order: the target is checked against the WORKSPACE again (a tampered journal must not reach
//   outside it, nor a protected path, nor go through a symlink; a git / exec-config / .env path is only touched
//   when the caller's `confirm` says yes); then the file as it is NOW is compared with what the agent left
//   (`sha256After`): a file the user changed, replaced or deleted since is reported and skipped, only `force`
//   overrides that (never for a directory or a link). A created file is removed by renaming it aside, checking
//   what was moved and putting it back if it is not what was expected, so a save by the user in the meantime
//   survives. A file is restored with `atomicWrite` and the identity of the file that was compared. Progress is
//   saved per file: an undo that is interrupted, or that met conflicts, can be run again and goes on where it
//   stopped (the turn is marked `undone` only when nothing is left). The residual race is the one of every
//   write in this package (see tools/fsutil.ts): the microseconds between the last look and the rename.

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsc,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { BigIntStats, Stats } from 'node:fs';
import { link, lstat, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { SESSION_ID_RE } from './session/records.js';
import { projectHash } from './session/projectHash.js';
import {
  PathChangedError,
  atomicWrite,
  identityOf,
  openRegularRead,
  sha256,
  type FileIdentity,
} from './tools/fsutil.js';
import type { CheckpointHook, PathFlag, TurnCheckpoint, WorkspaceLike } from './types.js';

export type { CheckpointHook };

// ------------------------------------------------------------------------------------------------ public types

/**
 * Why an entry was not undone.
 *  - modified_after: the file is not what the agent left (the user edited it, something replaced it).
 *  - missing: the file the agent left is gone.
 *  - unsafe_path: the journal names a path the workspace does not allow (outside, a link, protected, malformed).
 *  - needs_confirmation: a git / exec-config / .env path and no go-ahead was given.
 *  - backup_unusable: the saved copy is missing or is not the copy that was made.
 *  - io_error: the file system refused.
 */
export type ConflictReason =
  | 'modified_after'
  | 'missing'
  | 'unsafe_path'
  | 'needs_confirmation'
  | 'backup_unusable'
  | 'io_error';

export interface UndoConflict {
  /** Relative to the workspace root; escaped for display (never raw control characters). */
  path: string;
  reason: ConflictReason;
}

export interface UndoReport {
  turn: number;
  /** Files whose earlier content was written back. */
  restored: string[];
  /** Files the turn created that were removed. */
  removed: string[];
  conflicts: UndoConflict[];
  /** A shell command ran in this turn: whatever it did is NOT undone. */
  shellRan: boolean;
  /** Nothing is left to undo in this turn (it will not be offered again). False when `conflicts` is not empty. */
  complete: boolean;
  /** Entries that were already back in their original state (an undo that was repeated or interrupted). */
  unchanged: string[];
  /** Files outside the workspace the turn wrote: not journaled, not touched, not undoable. */
  outside: string[];
}

export interface UndoOptions {
  /** Overwrite a file the user changed since the agent wrote it. Never overrides a path or a type check. */
  force?: boolean;
  /**
   * Asked before a path with a flag (`git_internal`, `dotenv`, `exec_config`, `shell_startup`) is touched.
   * Without it such a path is refused (`needs_confirmation`).
   */
  confirm?: (req: { path: string; flags: PathFlag[] }) => boolean | Promise<boolean>;
}

/** A future "shadow git" implementation plugs in here. */
export interface Checkpointer extends CheckpointHook, TurnCheckpoint {
  beginTurn(turn: number): void;
  undoLastTurn(o?: UndoOptions): Promise<UndoReport | undefined>;
}

export type JournalErrorCode =
  'invalid' | 'unsafe' | 'io' | 'corrupt' | 'too_large' | 'limit' | 'no_turn' | 'undone';

/** The message is a fixed sentence: no path, no file content. It may be shown to the model. */
export class JournalError extends Error {
  readonly code: JournalErrorCode;
  constructor(code: JournalErrorCode, message: string) {
    super(message);
    this.name = 'JournalError';
    this.code = code;
  }
}

export interface JournalLimits {
  /** Largest file copied before a write. */
  maxFileBytes: number;
  maxTurnFiles: number;
  maxTurnBytes: number;
  /** Turns of one session that are kept. */
  keepTurns: number;
  /** Sessions of a project not touched for this long are deleted. */
  retentionMs: number;
}

export const DEFAULT_JOURNAL_LIMITS: JournalLimits = {
  maxFileBytes: 10 * 1024 * 1024,
  maxTurnFiles: 300,
  maxTurnBytes: 64 * 1024 * 1024,
  keepTurns: 100,
  retentionMs: 30 * 24 * 3600 * 1000,
};

export interface JournalOptions {
  /** The Frapto data directory (`Dirs.data`); the journal lives below `<dataDir>/checkpoints`. */
  dataDir: string;
  /** The workspace root. */
  root: string;
  sessionId: string;
  /** Every restore target goes through `workspace.resolve` again. */
  workspace: WorkspaceLike;
  limits?: Partial<JournalLimits>;
  /** Test seam: called right before an undo changes a file (where a race is staged, or a crash simulated). */
  beforeMutate?: (rel: string) => void | Promise<void>;
}

// ------------------------------------------------------------------------------------------------ constants

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES_READ = 1000;
const MAX_DIRS = 500;
const MAX_OUTSIDE = 100;
const MAX_REL_CHARS = 4096;
const MAX_HASH_BYTES = 256 * 1024 * 1024;
const MAX_SESSIONS_PER_PROJECT = 100;
const SHA_RE = /^[0-9a-f]{64}$/;
const BAK_RE = /^[0-9]{1,6}\.bak$/;
const TURN_DIR_RE = /^[1-9][0-9]{0,8}$/;
const ASIDE_RE = /^[1-9][0-9]*\.corrupt-[0-9a-f]{8}$/;
const PROTECTED_FLAGS: ReadonlySet<PathFlag> = new Set([
  'git_internal',
  'dotenv',
  'exec_config',
  'shell_startup',
]);
const POSIX = process.platform !== 'win32';
const MY_UID = typeof process.getuid === 'function' ? process.getuid() : undefined;
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';

// ------------------------------------------------------------------------------------------------ manifest

interface FileEntry {
  /** Relative to the workspace root, `/`-separated. */
  rel: string;
  existed: boolean;
  /** Permission bits before the turn (null: the file did not exist). */
  mode: number | null;
  sha256Before: string | null;
  /** What the agent left: a hash, or null when the file is gone. Meaningless while `pending`. */
  sha256After: string | null;
  /** Size and name of the copy (only for a file that existed). */
  size?: number;
  bak?: string;
  /** A write was announced (`beforeWrite`) and not confirmed (`afterWrite`). */
  pending?: true;
  /** The file was found different from what the agent left when the agent wrote it again. */
  foreign?: true;
  /** Undo is finished for this entry. */
  done?: true;
}

interface Manifest {
  v: 1;
  turn: number;
  shellRan: boolean;
  createdDirs: string[];
  files: FileEntry[];
  outside: string[];
  undone?: true;
}

const freshManifest = (turn: number): Manifest => ({
  v: 1,
  turn,
  shellRan: false,
  createdDirs: [],
  files: [],
  outside: [],
});

function fail(code: JournalErrorCode, message: string): never {
  throw new JournalError(code, message);
}

const errno = (e: unknown): string => {
  const c = (e as { code?: unknown } | null | undefined)?.code;
  return typeof c === 'string' ? c : 'unknown';
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isMode = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0o777;
const isHash = (v: unknown): v is string => typeof v === 'string' && SHA_RE.test(v);
const isSize = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** The manifest of `turn` as read from disk, or a JournalError('corrupt'). Paths are NOT judged here. */
function parseManifest(text: string, turn: number, maxFileBytes: number): Manifest {
  const bad = (): never => fail('corrupt', 'the journal of this turn is not valid');
  if (text.length > MAX_MANIFEST_BYTES) return bad();
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return bad();
  }
  if (!isRecord(v) || v['v'] !== 1 || v['turn'] !== turn || typeof v['shellRan'] !== 'boolean')
    return bad();
  const dirs = v['createdDirs'];
  const files = v['files'];
  const outside = v['outside'] ?? [];
  if (!Array.isArray(dirs) || dirs.length > MAX_DIRS || !dirs.every((d) => typeof d === 'string'))
    return bad();
  if (!Array.isArray(files) || files.length > MAX_ENTRIES_READ) return bad();
  if (
    !Array.isArray(outside) ||
    outside.length > MAX_OUTSIDE ||
    !outside.every((d) => typeof d === 'string' && d.length <= MAX_REL_CHARS)
  )
    return bad();
  const seen = new Set<string>();
  const baks = new Set<string>();
  const entries: FileEntry[] = [];
  for (const f of files) {
    if (!isRecord(f)) return bad();
    const rel = f['rel'];
    if (typeof rel !== 'string' || rel.length > MAX_REL_CHARS || seen.has(rel)) return bad();
    seen.add(rel);
    const existed = f['existed'];
    if (typeof existed !== 'boolean') return bad();
    const after = f['sha256After'] ?? null;
    if (after !== null && !isHash(after)) return bad();
    for (const flag of ['pending', 'foreign', 'done'] as const) {
      const x = f[flag];
      if (x !== undefined && x !== true) return bad();
    }
    const e: FileEntry = { rel, existed, mode: null, sha256Before: null, sha256After: after };
    if (existed) {
      const mode = f['mode'];
      const before = f['sha256Before'];
      const size = f['size'];
      const bak = f['bak'];
      if (
        !isMode(mode) ||
        !isHash(before) ||
        !isSize(size, maxFileBytes) ||
        typeof bak !== 'string' ||
        !BAK_RE.test(bak) ||
        baks.has(bak)
      )
        return bad();
      baks.add(bak);
      Object.assign(e, { mode, sha256Before: before, size, bak });
    } else if (f['mode'] !== null || f['sha256Before'] !== null) {
      return bad();
    }
    if (f['pending'] === true) e.pending = true;
    if (f['foreign'] === true) e.foreign = true;
    if (f['done'] === true) e.done = true;
    entries.push(e);
  }
  if (v['undone'] !== undefined && v['undone'] !== true) return bad();
  const m: Manifest = {
    v: 1,
    turn,
    shellRan: v['shellRan'],
    createdDirs: dirs as string[],
    files: entries,
    outside: outside as string[],
  };
  if (v['undone'] === true) m.undone = true;
  return m;
}

// ------------------------------------------------------------------------------------------------ paths

/** The segments of a manifest path, or undefined when it is not a plain relative path of names. */
function relSegments(rel: unknown): string[] | undefined {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_REL_CHARS) return undefined;
  if (rel.startsWith('/') || rel.startsWith('\\')) return undefined;
  if (process.platform === 'win32' && (rel.includes('\\') || /^[A-Za-z]:/.test(rel)))
    return undefined;
  for (let i = 0; i < rel.length; i++) {
    const c = rel.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return undefined; // includes NUL
    if (c >= 0xd800 && c <= 0xdfff) {
      const next = rel.charCodeAt(i + 1);
      if (!(c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)) return undefined;
      i++;
    }
  }
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return segs;
}

const hex = (c: number, width: number): string => c.toString(16).padStart(width, '0');

/** A path (or any text of the manifest) made safe to show: control and invisible characters escaped, capped. */
function showText(s: unknown): string {
  const t = typeof s === 'string' ? s : '(not text)';
  let out = '';
  for (const ch of t.slice(0, 200)) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) out += `\\x${hex(c, 2)}`;
    else if (
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0xfeff ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    )
      out += `\\u${hex(c, 4)}`;
    else out += ch;
  }
  return t.length > 200 ? `${out}…` : out;
}

const samePath = (a: string, b: string): boolean =>
  FOLD_CASE ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The `/`-separated path relative to `root` when `abs` is strictly inside it, else undefined. */
function insideRel(root: string, abs: string): string | undefined {
  if (!isAbsolute(abs) || abs.includes('\0')) return undefined;
  const a = FOLD_CASE ? abs.toLowerCase() : abs;
  const r = FOLD_CASE ? root.toLowerCase() : root;
  const prefix = r.endsWith(sep) ? r : r + sep;
  if (!a.startsWith(prefix)) return undefined;
  const rest = abs.slice(prefix.length);
  return rest === '' ? undefined : rest.split(sep).join('/');
}

// ------------------------------------------------------------------------------------------------ file system helpers

/** A directory of the journal: ours, a real directory (not a link), closed to others. Created (0700) when absent. */
function ensureDirSync(path: string): void {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (errno(e) !== 'ENOENT')
      return fail('io', `the journal directory cannot be inspected (${errno(e)})`);
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e2) {
      if (errno(e2) !== 'EEXIST')
        return fail('io', `the journal directory cannot be created (${errno(e2)})`);
    }
    try {
      st = lstatSync(path);
    } catch (e3) {
      return fail('io', `the journal directory cannot be inspected (${errno(e3)})`);
    }
  }
  if (st.isSymbolicLink())
    return fail('unsafe', 'a journal directory is a symbolic link; it is not used');
  if (!st.isDirectory()) return fail('unsafe', 'a journal directory is not a directory');
  if (POSIX && MY_UID !== undefined && st.uid !== MY_UID)
    return fail('unsafe', 'a journal directory belongs to another user');
  if (POSIX && (st.mode & 0o077) !== 0) {
    try {
      chmodSync(path, 0o700);
    } catch {
      return fail('unsafe', 'a journal directory is open to other users and cannot be tightened');
    }
  }
}

function fsyncDirBestEffort(dir: string): void {
  if (!POSIX) return;
  try {
    const fd = openSync(dir, fsc.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* some file systems refuse fsync on a directory */
  }
}

/** A new file, 0600, never through a link, never over an existing file, synced. */
function writeNewFileSync(path: string, data: Uint8Array): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600);
    if (POSIX) fchmodSync(fd, 0o600);
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(path);
    } catch {
      /* ignore */
    }
    return fail('io', `the journal could not be written (${errno(e)})`);
  }
}

/** The text of a small file; undefined when it does not exist; JournalError('corrupt') for anything else wrong. */
function readSmallFileSync(path: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max)
      return fail('corrupt', 'the journal of this turn is not valid');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, null);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString('utf8');
  } catch (e) {
    if (e instanceof JournalError) throw e;
    if (errno(e) === 'ENOENT') return undefined;
    return fail('corrupt', 'the journal of this turn cannot be read');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type Observed =
  | { kind: 'absent' }
  | { kind: 'file'; sha: string; size: number; mode: number; identity: FileIdentity }
  /** a directory, a link, a special file, or a file too large to judge: never touched */
  | { kind: 'other' }
  /** the file changed while it was being read */
  | { kind: 'unstable' };

const sameId = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

/** What is at `abs` now: absent, a regular file (with its hash), or something not to be touched. */
async function observe(abs: string): Promise<Observed> {
  let st: BigIntStats;
  try {
    st = await lstat(abs, { bigint: true });
  } catch (e) {
    if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') return { kind: 'absent' };
    throw e;
  }
  if (!st.isFile() || st.size > BigInt(MAX_HASH_BYTES)) return { kind: 'other' };
  let handle;
  try {
    ({ handle } = await openRegularRead(abs));
  } catch (e) {
    if (errno(e) === 'ENOENT') return { kind: 'absent' };
    if (e instanceof PathChangedError) return { kind: 'unstable' };
    if (errno(e) === 'not_regular_file') return { kind: 'other' };
    throw e;
  }
  try {
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_HASH_BYTES) return { kind: 'other' };
      h.update(buf.subarray(0, bytesRead));
    }
    const again = await lstat(abs, { bigint: true });
    const id = identityOf(st);
    if (!again.isFile() || !sameId(id, identityOf(again))) return { kind: 'unstable' };
    return {
      kind: 'file',
      sha: h.digest('hex'),
      size: total,
      mode: Number(st.mode) & 0o777,
      identity: id,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The bytes of a regular file of at most `max` bytes, and its permission bits. Throws when it is bigger or moves. */
async function readBounded(
  abs: string,
  max: number,
): Promise<{ bytes: Buffer; mode: number; sha: string }> {
  const before = await lstat(abs, { bigint: true });
  const { handle, stat } = await openRegularRead(abs);
  try {
    if (stat.size > max)
      return fail('too_large', 'the file is too large to checkpoint, so it is not written');
    const bytes = Buffer.alloc(stat.size);
    let off = 0;
    while (off < bytes.length) {
      const { bytesRead } = await handle.read(bytes, off, bytes.length - off, null);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, null);
    const moved = (): never =>
      fail('io', 'the file changed while it was being copied; nothing was written');
    if (off !== bytes.length || extra.bytesRead !== 0) return moved();
    const after = await lstat(abs, { bigint: true });
    if (!sameId(identityOf(before), identityOf(after))) return moved();
    return { bytes, mode: stat.mode & 0o777, sha: sha256(bytes) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function checkTurn(turn: number): void {
  if (!Number.isSafeInteger(turn) || turn < 1 || turn > 999_999_999)
    return fail('invalid', 'the turn number is not valid');
}

// ------------------------------------------------------------------------------------------------ the journal

interface TurnState {
  turn: number;
  dir: string;
  manifest: Manifest;
  bytes: number;
  nextBak: number;
}

type EntryOutcome =
  { kind: 'restored' | 'removed' | 'unchanged' } | { kind: 'conflict'; reason: ConflictReason };

export class Journal implements Checkpointer {
  /** Things worth telling the user (a damaged turn that was set aside). */
  readonly warnings: string[] = [];

  private current: number | undefined;
  private readonly turns = new Map<number, TurnState>();
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly realRoot: string,
    private readonly sessionDir: string,
    private readonly projectDir: string,
    private readonly sessionId: string,
    private readonly workspace: WorkspaceLike,
    private readonly limits: JournalLimits,
    private readonly beforeMutate: ((rel: string) => void | Promise<void>) | undefined,
  ) {}

  /** Opens (creates) the journal of one session. Throws JournalError; the caller decides about NOOP_CHECKPOINT. */
  static async open(o: JournalOptions): Promise<Journal> {
    if (typeof o.sessionId !== 'string' || !SESSION_ID_RE.test(o.sessionId))
      return fail('invalid', 'the session id is not valid');
    if (
      typeof o.dataDir !== 'string' ||
      o.dataDir === '' ||
      !isAbsolute(o.dataDir) ||
      o.dataDir.includes('\0')
    )
      return fail('invalid', 'the data directory is not valid');
    let realRoot: string;
    try {
      realRoot = await realpath(o.root);
      const wsRoot = await realpath(o.workspace.root);
      if (!samePath(realRoot, wsRoot))
        return fail('invalid', 'the journal root is not the workspace root');
    } catch (e) {
      if (e instanceof JournalError) throw e;
      return fail('io', `the workspace root cannot be resolved (${errno(e)})`);
    }
    let data: string;
    try {
      mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
      data = await realpath(o.dataDir);
    } catch (e) {
      return fail('io', `the data directory cannot be created (${errno(e)})`);
    }
    const checkpoints = join(data, 'checkpoints');
    const projectDir = join(checkpoints, projectHash(realRoot));
    const sessionDir = join(projectDir, o.sessionId);
    for (const d of [data, checkpoints, projectDir, sessionDir]) ensureDirSync(d);
    const j = new Journal(
      realRoot,
      sessionDir,
      projectDir,
      o.sessionId,
      o.workspace,
      { ...DEFAULT_JOURNAL_LIMITS, ...o.limits },
      o.beforeMutate,
    );
    j.pruneSessions();
    return j;
  }

  // ---------------------------------------------------------------------------- the hook

  beginTurn(turn: number): void {
    checkTurn(turn);
    // the directories must still be ours, real directories, and writable: a turn that cannot be journaled does
    // not start
    ensureDirSync(dirname(dirname(dirname(this.sessionDir))));
    ensureDirSync(dirname(dirname(this.sessionDir)));
    ensureDirSync(this.projectDir);
    ensureDirSync(this.sessionDir);
    this.current = turn;
    this.pruneTurns();
  }

  /** The hook of one tool call: its writes are journaled under `turn`, whatever the latest turn is by then. */
  hookFor(turn: number, toolCallId: string): CheckpointHook {
    checkTurn(turn);
    if (typeof toolCallId !== 'string' || toolCallId === '')
      return fail('invalid', 'the tool call id is not valid');
    return {
      beforeWrite: (p) => this.beforeWriteIn(turn, p),
      afterWrite: (p) => this.afterWriteIn(turn, p),
      noteDirCreated: (p) => this.noteDirCreatedIn(turn, p),
      noteShell: () => this.noteShellIn(turn),
    };
  }

  beforeWrite(realPath: string): Promise<void> {
    return this.beforeWriteIn(undefined, realPath);
  }
  afterWrite(realPath: string): Promise<void> {
    return this.afterWriteIn(undefined, realPath);
  }
  noteDirCreated(realPath: string): void {
    this.noteDirCreatedIn(undefined, realPath);
  }
  noteShell(): void {
    this.noteShellIn(undefined);
  }

  // ---------------------------------------------------------------------------- serialisation and state

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The state of a turn for writing into it (its directory is created). */
  private stateForWrite(turnIn: number | undefined): TurnState {
    const turn = turnIn ?? this.current;
    if (turn === undefined)
      return fail('no_turn', 'no turn has begun, so the checkpoint cannot record this');
    const ts = this.loadTurn(turn, true);
    if (ts === undefined) return fail('io', 'the journal of this turn cannot be created');
    if (ts.manifest.undone === true)
      return fail(
        'undone',
        'this turn was already undone, so nothing more can be journaled into it',
      );
    return ts;
  }

  /**
   * Load (or create) the state of `turn`. A damaged manifest is set aside: with `create` the turn starts empty,
   * without it a `corrupt` error says which turn was lost.
   */
  private loadTurn(turn: number, create: boolean): TurnState | undefined {
    const cached = this.turns.get(turn);
    if (cached !== undefined) return cached;
    const dir = join(this.sessionDir, String(turn));
    let exists = true;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory())
        return fail('unsafe', 'a journal directory is a link or not a directory');
    } catch (e) {
      if (e instanceof JournalError) throw e;
      if (errno(e) !== 'ENOENT') return fail('io', `the journal cannot be inspected (${errno(e)})`);
      exists = false;
    }
    if (!exists && !create) return undefined;
    ensureDirSync(this.sessionDir);
    ensureDirSync(dir);

    let manifest: Manifest | undefined;
    try {
      const text = readSmallFileSync(join(dir, 'manifest.json'), MAX_MANIFEST_BYTES);
      if (text !== undefined) manifest = parseManifest(text, turn, this.limits.maxFileBytes);
    } catch (e) {
      if (!(e instanceof JournalError) || e.code !== 'corrupt') throw e;
      this.setAside(turn, dir);
      if (create) return this.loadTurn(turn, true);
      return fail(
        'corrupt',
        `The undo journal of turn ${turn} was damaged and was set aside; nothing was changed.`,
      );
    }
    const m = manifest ?? freshManifest(turn);
    // copies that no manifest names (a crash between the copy and the manifest) are leftovers
    let nextBak = 1;
    const named = new Set(m.files.flatMap((f) => (f.bak !== undefined ? [f.bak] : [])));
    try {
      for (const name of readdirSync(dir)) {
        if (!BAK_RE.test(name)) continue;
        nextBak = Math.max(nextBak, parseInt(name, 10) + 1);
        if (!named.has(name)) {
          try {
            unlinkSync(join(dir, name));
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* the directory is checked again at the next write */
    }
    const ts: TurnState = {
      turn,
      dir,
      manifest: m,
      bytes: m.files.reduce((n, f) => n + (f.size ?? 0), 0),
      nextBak,
    };
    this.turns.set(turn, ts);
    return ts;
  }

  /** A damaged journal of a turn: moved away (never trusted, not deleted at once), and said so. */
  private setAside(turn: number, dir: string): void {
    this.turns.delete(turn);
    try {
      renameSync(dir, `${dir}.corrupt-${randomBytes(4).toString('hex')}`);
    } catch {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    this.warnings.push(
      `The undo journal of turn ${turn} was damaged and was set aside; that turn cannot be undone.`,
    );
  }

  /** Change the manifest: the new one is written (atomically) BEFORE it replaces the one in memory. */
  private commit(ts: TurnState, change: (m: Manifest) => void): void {
    const next = structuredClone(ts.manifest);
    change(next);
    const tmp = join(ts.dir, `manifest.${randomBytes(6).toString('hex')}.tmp`);
    writeNewFileSync(tmp, Buffer.from(JSON.stringify(next), 'utf8'));
    try {
      renameSync(tmp, join(ts.dir, 'manifest.json'));
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      return fail('io', `the journal could not be written (${errno(e)})`);
    }
    fsyncDirBestEffort(ts.dir);
    ts.manifest = next;
  }

  // ---------------------------------------------------------------------------- recording

  private beforeWriteIn(turnIn: number | undefined, realPath: string): Promise<void> {
    return this.serial(async () => {
      const ts = this.stateForWrite(turnIn);
      const rel = insideRel(this.realRoot, realPath);
      if (rel === undefined) {
        if (!isAbsolute(realPath) || realPath.includes('\0') || realPath.length > MAX_REL_CHARS)
          return fail('invalid', 'the path is not valid');
        if (ts.manifest.outside.includes(realPath)) return;
        if (ts.manifest.outside.length >= MAX_OUTSIDE)
          return fail('limit', 'too many files outside the workspace were written in this turn');
        this.commit(ts, (m) => void m.outside.push(realPath));
        return;
      }
      if (relSegments(rel) === undefined) return fail('invalid', 'the path is not valid');
      const entry = ts.manifest.files.find((f) => f.rel === rel);
      if (entry !== undefined) {
        // Written before in this turn: the copy of the original is kept. What matters now is whether somebody
        // else touched the file since the agent left it (then undo must not overwrite that).
        const now = await observe(realPath).catch((e: unknown) =>
          fail('io', `the file cannot be inspected (${errno(e)})`),
        );
        const agrees = entry.pending
          ? entry.existed
            ? now.kind === 'file' && now.sha === entry.sha256Before
            : now.kind === 'absent'
          : entry.sha256After === null
            ? now.kind === 'absent'
            : now.kind === 'file' && now.sha === entry.sha256After;
        this.commit(ts, (m) => {
          const e = m.files.find((f) => f.rel === rel);
          if (e === undefined) return;
          e.pending = true;
          delete e.done;
          if (!agrees) e.foreign = true;
        });
        return;
      }
      if (ts.manifest.files.length >= this.limits.maxTurnFiles)
        return fail('limit', 'too many files were written in this turn to journal them all');
      let st: BigIntStats | undefined;
      try {
        st = await lstat(realPath, { bigint: true });
      } catch (e) {
        if (errno(e) !== 'ENOENT' && errno(e) !== 'ENOTDIR')
          return fail('io', `the file cannot be inspected (${errno(e)})`);
      }
      if (st === undefined) {
        this.commit(ts, (m) => {
          m.files.push({
            rel,
            existed: false,
            mode: null,
            sha256Before: null,
            sha256After: null,
            pending: true,
          });
        });
        return;
      }
      if (!st.isFile())
        return fail('invalid', 'the path is not a regular file, so it is not journaled');
      let copy: { bytes: Buffer; mode: number; sha: string };
      try {
        copy = await readBounded(realPath, this.limits.maxFileBytes);
      } catch (e) {
        if (e instanceof JournalError) throw e;
        return fail('io', `the file cannot be copied (${errno(e)})`);
      }
      if (ts.bytes + copy.bytes.length > this.limits.maxTurnBytes)
        return fail('limit', 'too much data was written in this turn to journal it all');
      const bak = `${ts.nextBak++}.bak`;
      writeNewFileSync(join(ts.dir, bak), copy.bytes);
      try {
        this.commit(ts, (m) => {
          m.files.push({
            rel,
            existed: true,
            mode: copy.mode,
            sha256Before: copy.sha,
            sha256After: null,
            size: copy.bytes.length,
            bak,
            pending: true,
          });
        });
      } catch (e) {
        try {
          unlinkSync(join(ts.dir, bak));
        } catch {
          /* ignore */
        }
        throw e;
      }
      ts.bytes += copy.bytes.length;
    });
  }

  private afterWriteIn(turnIn: number | undefined, realPath: string): Promise<void> {
    return this.serial(async () => {
      const ts = this.stateForWrite(turnIn);
      const rel = insideRel(this.realRoot, realPath);
      if (rel === undefined) return; // outside: noted by beforeWrite, nothing more to know
      if (!ts.manifest.files.some((f) => f.rel === rel))
        return fail('invalid', 'a write was reported that was never announced');
      const now = await observe(realPath).catch((e: unknown) =>
        fail('io', `the file cannot be inspected (${errno(e)})`),
      );
      if (now.kind !== 'file' && now.kind !== 'absent')
        return fail('io', 'the file is not a regular file after the write');
      this.commit(ts, (m) => {
        const e = m.files.find((f) => f.rel === rel);
        if (e === undefined) return;
        e.sha256After = now.kind === 'file' ? now.sha : null;
        delete e.pending;
      });
    });
  }

  private noteDirCreatedIn(turnIn: number | undefined, realPath: string): void {
    const ts = this.stateForWrite(turnIn);
    const rel = insideRel(this.realRoot, realPath);
    if (rel === undefined || relSegments(rel) === undefined) return; // outside: never removed by undo
    if (ts.manifest.createdDirs.includes(rel)) return;
    if (ts.manifest.createdDirs.length >= MAX_DIRS)
      return fail('limit', 'too many directories were created in this turn to journal them all');
    this.commit(ts, (m) => void m.createdDirs.push(rel));
  }

  private noteShellIn(turnIn: number | undefined): void {
    const ts = this.stateForWrite(turnIn);
    if (ts.manifest.shellRan) return;
    this.commit(ts, (m) => void (m.shellRan = true));
  }

  // ---------------------------------------------------------------------------- undo

  undoLastTurn(o: UndoOptions = {}): Promise<UndoReport | undefined> {
    return this.serial(() => this.undoInner(o));
  }

  private async undoInner(o: UndoOptions): Promise<UndoReport | undefined> {
    const numbers: number[] = [];
    try {
      for (const name of readdirSync(this.sessionDir)) {
        if (TURN_DIR_RE.test(name)) numbers.push(parseInt(name, 10));
      }
    } catch (e) {
      if (errno(e) === 'ENOENT') return undefined;
      return fail('io', `the journal cannot be read (${errno(e)})`);
    }
    numbers.sort((a, b) => b - a);
    for (const n of numbers) {
      // read from disk every time: what undo acts on is what is stored now (validated), not a memory of it
      this.turns.delete(n);
      const ts = this.loadTurn(n, false); // throws `corrupt` (and sets the turn aside) for a damaged one
      if (ts === undefined) continue;
      const m = ts.manifest;
      if (m.undone === true) continue;
      const empty =
        m.files.length === 0 && m.createdDirs.length === 0 && !m.shellRan && m.outside.length === 0;
      if (empty) continue;
      return this.applyUndo(ts, o);
    }
    return undefined;
  }

  private async applyUndo(ts: TurnState, o: UndoOptions): Promise<UndoReport> {
    const m = ts.manifest;
    const report: UndoReport = {
      turn: ts.turn,
      restored: [],
      removed: [],
      conflicts: [],
      shellRan: m.shellRan,
      complete: false,
      unchanged: [],
      outside: m.outside.map(showText),
    };
    const conflict = (rel: string, reason: ConflictReason): void =>
      void report.conflicts.push({ path: showText(rel), reason });

    for (const e of structuredClone(m.files)) {
      const shown = showText(e.rel);
      if (e.done === true) {
        report.unchanged.push(shown);
        continue;
      }
      const outcome = await this.undoEntry(ts, e, o);
      if (outcome.kind === 'conflict') {
        conflict(e.rel, outcome.reason);
        continue;
      }
      if (outcome.kind === 'restored') report.restored.push(shown);
      else if (outcome.kind === 'removed') report.removed.push(shown);
      else report.unchanged.push(shown);
      // saved per file: an undo that stops here goes on after this entry when it is run again
      this.commit(ts, (mm) => {
        const x = mm.files.find((f) => f.rel === e.rel);
        if (x !== undefined) {
          x.done = true;
          delete x.pending;
        }
      });
    }

    // directories the turn created: deepest first, and only while they are empty
    const dirs = [...m.createdDirs].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const rel of dirs) {
      const checked = await this.checkTarget(rel, o);
      if (checked.kind === 'conflict') {
        conflict(rel, checked.reason);
        continue;
      }
      try {
        if (!samePath(await realpath(dirname(checked.abs)), dirname(checked.abs))) {
          conflict(rel, 'unsafe_path');
          continue;
        }
        const st = await lstat(checked.abs);
        if (st.isSymbolicLink() || !st.isDirectory()) continue; // not ours to remove
        await rmdir(checked.abs); // fails on a directory that is not empty: it stays
      } catch {
        /* gone, or not empty: nothing to report */
      }
    }

    if (report.conflicts.length === 0) {
      this.commit(ts, (mm) => void (mm.undone = true));
      for (const f of m.files) {
        if (f.bak !== undefined) {
          try {
            unlinkSync(join(ts.dir, f.bak));
          } catch {
            /* ignore */
          }
        }
      }
      this.turns.delete(ts.turn);
      report.complete = true;
    }
    return report;
  }

  /** The target of an entry, checked against the workspace NOW, or the reason it is refused. */
  private async checkTarget(
    rel: string,
    o: UndoOptions,
  ): Promise<{ kind: 'ok'; abs: string } | { kind: 'conflict'; reason: ConflictReason }> {
    const segs = relSegments(rel);
    if (segs === undefined) return { kind: 'conflict', reason: 'unsafe_path' };
    const abs = join(this.realRoot, ...segs);
    let v;
    try {
      v = await this.workspace.resolve(abs, 'write');
    } catch {
      return { kind: 'conflict', reason: 'unsafe_path' };
    }
    if (
      !v.ok ||
      !v.inside ||
      !samePath(v.real, abs) ||
      v.flags.includes('symlink_escape') ||
      v.flags.includes('outside_workspace')
    )
      return { kind: 'conflict', reason: 'unsafe_path' };
    const flagged = v.flags.filter((f) => PROTECTED_FLAGS.has(f));
    if (flagged.length > 0) {
      let yes = false;
      if (o.confirm !== undefined) {
        try {
          yes = (await o.confirm({ path: showText(rel), flags: flagged })) === true;
        } catch {
          yes = false;
        }
      }
      if (!yes) return { kind: 'conflict', reason: 'needs_confirmation' };
    }
    return { kind: 'ok', abs };
  }

  private async undoEntry(ts: TurnState, e: FileEntry, o: UndoOptions): Promise<EntryOutcome> {
    const checked = await this.checkTarget(e.rel, o);
    if (checked.kind === 'conflict') return checked;
    const abs = checked.abs;
    let cur: Observed;
    try {
      cur = await observe(abs);
    } catch {
      return { kind: 'conflict', reason: 'io_error' };
    }
    const original = e.existed
      ? cur.kind === 'file' && cur.sha === e.sha256Before
      : cur.kind === 'absent';
    if (original) return { kind: 'unchanged' };
    if (cur.kind === 'other' || cur.kind === 'unstable')
      return { kind: 'conflict', reason: 'modified_after' }; // never overridden, not even by force
    const asAgentLeft =
      e.pending !== true &&
      (e.sha256After === null
        ? cur.kind === 'absent'
        : cur.kind === 'file' && cur.sha === e.sha256After);
    if ((!asAgentLeft || e.foreign === true) && o.force !== true) {
      return { kind: 'conflict', reason: cur.kind === 'absent' ? 'missing' : 'modified_after' };
    }

    if (this.beforeMutate !== undefined) await this.beforeMutate(e.rel);

    try {
      // the directory above must still be what the check saw (a swapped directory would redirect the rename)
      if (!samePath(await realpath(dirname(abs)), dirname(abs)))
        return { kind: 'conflict', reason: 'unsafe_path' };
      if (!e.existed) {
        if (cur.kind !== 'file') return { kind: 'unchanged' };
        return await this.removeCreated(abs, cur.sha);
      }
      return await this.restoreFile(ts, e, abs, cur);
    } catch (err) {
      if (err instanceof PathChangedError) return { kind: 'conflict', reason: 'modified_after' };
      return { kind: 'conflict', reason: 'io_error' };
    }
  }

  /**
   * Remove a file the turn created, but only the file that was seen: rename it aside (one atomic step), look at
   * what was moved, and put it back (never over something new) if it is not what was expected.
   */
  private async removeCreated(abs: string, expectedSha: string): Promise<EntryOutcome> {
    const tmp = join(dirname(abs), `.frapto-${randomBytes(8).toString('hex')}.tmp`);
    try {
      await rename(abs, tmp);
    } catch (e) {
      if (errno(e) === 'ENOENT') return { kind: 'unchanged' };
      throw e;
    }
    const moved = await observe(tmp).catch((): Observed => ({ kind: 'other' }));
    if (moved.kind === 'file' && moved.sha === expectedSha) {
      await unlink(tmp);
      return { kind: 'removed' };
    }
    // not what was seen: give it back
    try {
      await link(tmp, abs);
      await unlink(tmp).catch(() => undefined);
    } catch {
      // somebody created the name in the meantime: keep the moved file under a visible name instead of losing it
      await rename(tmp, `${abs}.frapto-kept-${randomBytes(3).toString('hex')}`).catch(
        () => undefined,
      );
    }
    return { kind: 'conflict', reason: 'modified_after' };
  }

  private async restoreFile(
    ts: TurnState,
    e: FileEntry,
    abs: string,
    cur: Observed,
  ): Promise<EntryOutcome> {
    if (e.bak === undefined || e.sha256Before === null || e.mode === null)
      return { kind: 'conflict', reason: 'backup_unusable' };
    let bytes: Buffer;
    try {
      const { handle, stat } = await openRegularRead(join(ts.dir, e.bak));
      try {
        if (stat.size !== e.size || stat.size > this.limits.maxFileBytes)
          return { kind: 'conflict', reason: 'backup_unusable' };
        bytes = Buffer.alloc(stat.size);
        let off = 0;
        while (off < bytes.length) {
          const { bytesRead } = await handle.read(bytes, off, bytes.length - off, null);
          if (bytesRead === 0) break;
          off += bytesRead;
        }
        if (off !== bytes.length) return { kind: 'conflict', reason: 'backup_unusable' };
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return { kind: 'conflict', reason: 'backup_unusable' };
    }
    if (sha256(bytes) !== e.sha256Before) return { kind: 'conflict', reason: 'backup_unusable' };
    await atomicWrite(abs, bytes, e.mode, {
      expect: cur.kind === 'file' ? cur.identity : 'absent',
    });
    return { kind: 'restored' };
  }

  // ---------------------------------------------------------------------------- clean-up

  /** Sessions of this project not touched for the retention time, and the oldest beyond the cap. */
  private pruneSessions(): void {
    try {
      const now = Date.now();
      const found: { name: string; mtime: number }[] = [];
      for (const name of readdirSync(this.projectDir)) {
        if (!SESSION_ID_RE.test(name) || name === this.sessionId) continue;
        const st = lstatSync(join(this.projectDir, name));
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        found.push({ name, mtime: st.mtimeMs });
      }
      found.sort((a, b) => b.mtime - a.mtime);
      found.forEach((s, i) => {
        if (now - s.mtime > this.limits.retentionMs || i >= MAX_SESSIONS_PER_PROJECT - 1) {
          rmSync(join(this.projectDir, s.name), { recursive: true, force: true });
        }
      });
    } catch {
      /* clean-up never stops a session */
    }
  }

  /** Turns of this session beyond the newest `keepTurns`, and set-aside directories past the retention time. */
  private pruneTurns(): void {
    try {
      const turns: number[] = [];
      for (const name of readdirSync(this.sessionDir)) {
        const p = join(this.sessionDir, name);
        if (TURN_DIR_RE.test(name)) {
          turns.push(parseInt(name, 10));
        } else if (ASIDE_RE.test(name)) {
          const st = lstatSync(p);
          if (st.isDirectory() && Date.now() - st.mtimeMs > this.limits.retentionMs)
            rmSync(p, { recursive: true, force: true });
        }
      }
      turns.sort((a, b) => b - a);
      for (const t of turns.slice(this.limits.keepTurns)) {
        const p = join(this.sessionDir, String(t));
        const st = lstatSync(p);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        this.turns.delete(t);
        rmSync(p, { recursive: true, force: true });
      }
    } catch {
      /* clean-up never stops a turn */
    }
  }
}

/** For `--no-session` and when the journal cannot be opened: nothing is recorded, nothing can be undone. */
export const NOOP_CHECKPOINT: Checkpointer = {
  beginTurn: () => undefined,
  beforeWrite: () => Promise.resolve(),
  afterWrite: () => Promise.resolve(),
  noteDirCreated: () => undefined,
  noteShell: () => undefined,
  undoLastTurn: () => Promise.resolve(undefined),
};
