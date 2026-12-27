// SPDX-License-Identifier: Apache-2.0
//
// The session store: one append-only JSON Lines file per session, `<data>/sessions/<projectHash>/<id>.jsonl`.
//
// WHAT IS PROMISED
//  - Nothing secret on disk. Every record is rebuilt field by field and redacted on its way out (records.ts);
//    the file holds no token, no URL and no environment.
//  - Private. Directories 0700, files 0600 (an existing directory or file with looser permissions is tightened,
//    one that belongs to somebody else, is a link, a pipe or has other hard links is refused). Files are opened
//    with O_NOFOLLOW, directories are checked with lstat first.
//  - Append-only and one record per line. Appends are written with ONE write call per record to a file opened
//    O_APPEND; the line is JSON (newlines, U+2028 and U+2029 are escaped), so content cannot start a new record.
//  - Fail closed. `append` writes synchronously and THROWS when the disk refuses; the writer then stays broken
//    (no later write is tried, `flush` rejects), which is what makes the loop stop the turn (its contract: no tool
//    may run that cannot be recorded). A synchronous write also means a record that `append` accepted survives
//    `kill -9` of the process (it is in the kernel's hands), and that the order of records is the order of calls.
//  - One writer per session: `<id>.lock` names the process that writes it. A lock of a process that is gone is
//    taken over; a live one makes `resume` fail with `in_use`. (A session id is also never reused: ids are 80
//    random bits and the file is created with O_EXCL.)
//  - A file from disk is DATA, not truth (see records.ts): `loadSession` re-validates every line, drops what does
//    not belong (system messages, results nobody asked for), refuses a file of another project or version, and
//    repairs the history so the next request is valid. Reading is bounded (file size, line length, warnings).
//
// WHAT IS NOT: a person who can write `<data>` can read, replace or delete sessions (they are the same user);
// the log is a record of the conversation, not a security boundary against its owner. The `approval` and `route`
// of a header are information for display: nothing here, and nothing that reads them, may take them as a
// permission (the approval mode of a resumed session comes from the current configuration, never from the file).

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  chmodSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { open as openAsync, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeForTerminal } from '../terminal.js';
import type { ChatMessage, HistoryTrace, SessionRecord, SessionSink } from '../types.js';
import type { SummaryState } from '../context/message.js';
import { defaultContextSettings } from '../context/settings.js';
import { isSaneCount } from '../context/usage.js';
import { SessionError, type SessionErrorCode } from './errors.js';
import { ReplayLog } from './compaction.js';
import { repairWithOrigin, trimPlan } from './history.js';
import {
  MAX_LINE_BYTES,
  MAX_TURN,
  SESSION_ID_RE,
  cleanMeta,
  parseRecord,
  prepareRecord,
} from './records.js';
import { acquireLock, lockIsMine, releaseLock, type LockHandle } from './lock.js';
import { projectHash } from './projectHash.js';

export { SessionError } from './errors.js';
export type { SessionErrorCode } from './errors.js';
export { SESSION_ID_RE } from './records.js';

/** A session file larger than this is not opened (a session that long needs compaction, which is Phase 3b). */
export const MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024;
/** `listSessions` shows at most this many sessions, the most recently updated. */
export const MAX_LISTED_SESSIONS = 1000;
const PREVIEW_CHARS = 80;
const MAX_WARNINGS = 20;
const MAX_UNDO_RECORDS = 10_000;
/** The head of a file that is read to find its header (and, for a listing, the first question). */
const HEADER_READ_BYTES = 64 * 1024;

const POSIX = process.platform !== 'win32';
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
// opening a pipe for reading blocks until a writer comes: O_NONBLOCK returns at once and the type is checked on
// the open descriptor (it changes nothing for a regular file)
const NONBLOCK = constants.O_NONBLOCK ?? 0;
const MY_UID = typeof process.getuid === 'function' ? process.getuid() : undefined;

const fail = (code: SessionErrorCode, message: string): never => {
  throw new SessionError(code, message);
};
const errno = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? 'unknown');

type Redact = (s: string) => string;
type WriteSync = (fd: number, buf: Uint8Array) => number;

// ------------------------------------------------------------------------------------------------ ids

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** "s_" + 16 lowercase base32 characters = 80 random bits. */
function newId(): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of randomBytes(10)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `s_${out}`;
}

function checkId(id: unknown, allowLatest: boolean): string {
  if (typeof id !== 'string') return fail('invalid_id', 'a session id is a string');
  if (allowLatest && id === 'latest') return id;
  if (!SESSION_ID_RE.test(id)) {
    return fail(
      'invalid_id',
      'a session id looks like s_ followed by 16 letters and digits (a-z, 2-7)',
    );
  }
  return id;
}

// ------------------------------------------------------------------------------------------------ directories

function checkStat(st: Stats, what: string): void {
  if (!POSIX) return;
  if (MY_UID !== undefined && st.uid !== MY_UID) fail('unsafe', `${what} belongs to another user`);
}

/**
 * `path` must be a real directory (not a link) of ours. With `create` it is made (0700); with `tighten` loose
 * permissions are taken away. Returns false when it does not exist and `create` is off.
 */
function ensureDir(path: string, o: { create: boolean; tighten: boolean }): boolean {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (errno(e) !== 'ENOENT')
      return fail('io', `cannot inspect the session directory (${errno(e)})`);
    if (!o.create) return false;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e2) {
      if (errno(e2) !== 'EEXIST')
        return fail('io', `cannot create the session directory (${errno(e2)})`);
    }
    try {
      st = lstatSync(path);
    } catch (e3) {
      return fail('io', `cannot inspect the session directory (${errno(e3)})`);
    }
  }
  if (st.isSymbolicLink())
    return fail('unsafe', 'a session directory is a symbolic link; it is not used');
  if (!st.isDirectory()) return fail('unsafe', 'a session directory is not a directory');
  checkStat(st, 'a session directory');
  if (POSIX && (st.mode & 0o077) !== 0 && (o.create || o.tighten)) {
    try {
      chmodSync(path, 0o700);
    } catch {
      fail('unsafe', 'a session directory is open to other users and cannot be tightened');
    }
  }
  return true;
}

interface ProjectDir {
  dir: string;
  realRoot: string;
}

async function realRootOf(root: unknown): Promise<string> {
  if (typeof root !== 'string' || root === '') return fail('io', 'the project root is missing');
  try {
    return await realpath(root);
  } catch (e) {
    return fail('io', `the project root cannot be resolved (${errno(e)})`);
  }
}

function dataDirOf(dataDir: unknown): string {
  if (typeof dataDir !== 'string' || dataDir === '')
    return fail('io', 'the data directory is missing');
  return dataDir;
}

/** The project's directory; `undefined` when it does not exist and `create` is off. */
async function projectDir(
  dataDirIn: unknown,
  root: unknown,
  o: { create: boolean; tighten: boolean },
): Promise<ProjectDir | undefined> {
  const dataDir = dataDirOf(dataDirIn);
  const realRoot = await realRootOf(root);
  if (o.create) {
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      return fail('io', `cannot create the data directory (${errno(e)})`);
    }
  }
  const sessions = join(dataDir, 'sessions');
  if (!ensureDir(sessions, o)) return undefined;
  const dir = join(sessions, projectHash(realRoot));
  if (!ensureDir(dir, o)) return undefined;
  return { dir, realRoot };
}

// ------------------------------------------------------------------------------------------------ the header

interface Header {
  type: 'header';
  v: 1;
  id: string;
  cwd: string;
  createdAt: string;
  route: string;
  approval: string;
  cliVersion: string;
}

/** The header of a file about to be used as session `id` of the project at `realRoot`. */
function readHeader(value: Record<string, unknown>, id: string, realRoot: string): Header {
  const v = value['v'];
  if (v !== 1) {
    const shown = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : 'unknown';
    return fail(
      'unsupported_version',
      `This session was written in file format ${shown}, which this version of frapto does not know: it ` +
        'cannot be opened with this version of frapto. Update frapto, or start a new session.',
    );
  }
  if (value['id'] !== id)
    return fail('corrupt', 'the session file does not belong to this session id');
  if (value['cwd'] !== realRoot) {
    return fail(
      'wrong_project',
      'this session belongs to another project directory and cannot be resumed from here',
    );
  }
  return {
    type: 'header',
    v: 1,
    id,
    cwd: realRoot,
    createdAt: cleanMeta(value['createdAt'], undefined).slice(0, 40),
    route: cleanMeta(value['route'], undefined),
    approval: cleanMeta(value['approval'], undefined),
    cliVersion: cleanMeta(value['cliVersion'], undefined),
  };
}

function firstLine(buf: Buffer): Buffer | undefined {
  const nl = buf.indexOf(0x0a);
  if (nl === -1) return undefined;
  return buf.subarray(0, nl);
}

function headerOf(buf: Buffer, id: string, realRoot: string, complete: boolean): Header {
  const raw = firstLine(buf) ?? (complete ? buf : undefined);
  if (raw === undefined || raw.length === 0 || raw.length > MAX_LINE_BYTES) {
    return fail('corrupt', 'this does not look like a frapto session file');
  }
  const p = parseRecord(raw.toString('utf8'));
  if (p.kind !== 'header') return fail('corrupt', 'this does not look like a frapto session file');
  return readHeader(p.value, id, realRoot);
}

// ------------------------------------------------------------------------------------------------ locks

function lockOrThrow(lockPath: string): LockHandle {
  const r = acquireLock(lockPath);
  if (!r.ok) return fail(r.code, r.message);
  return r.lock;
}

// ------------------------------------------------------------------------------------------------ the writer

export interface CreateOptions {
  dataDir: string;
  root: string;
  route: string;
  approval: string;
  cliVersion: string;
  redact: Redact;
  /** For timestamps (tests). */
  now?: () => Date;
  /** Replaces `fs.writeSync` (tests: a disk that fills up). */
  writeSync?: WriteSync;
  /** The file stops growing here (default and maximum: what `loadSession` accepts; lower in tests). */
  maxFileBytes?: number;
}

export interface ResumeOptions {
  dataDir: string;
  root: string;
  id: string;
  redact: Redact;
  now?: () => Date;
  writeSync?: WriteSync;
  maxFileBytes?: number;
}

/** The limit of one session file: what the reader accepts, or less. */
function fileLimit(wanted: number | undefined): number {
  return typeof wanted === 'number' && Number.isFinite(wanted) && wanted > 0
    ? Math.min(Math.floor(wanted), MAX_SESSION_FILE_BYTES)
    : MAX_SESSION_FILE_BYTES;
}

const SIZE_MESSAGE =
  'this session has reached the size limit of a session file and cannot be extended: start a new session to go on';

const LS_FIX = (s: string): string => s.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export class SessionWriter implements SessionSink {
  readonly id: string;
  private fd: number;
  private readonly lock: LockHandle;
  private readonly redact: Redact;
  private readonly now: () => Date;
  private readonly write: WriteSync;
  private broken = false;
  private closed = false;
  private size: number;
  private readonly maxBytes: number;

  private constructor(o: {
    id: string;
    fd: number;
    lock: LockHandle;
    redact: Redact;
    now: () => Date;
    write: WriteSync;
    size: number;
    maxBytes: number | undefined;
  }) {
    this.id = o.id;
    this.fd = o.fd;
    this.lock = o.lock;
    this.redact = o.redact;
    this.now = o.now;
    this.write = o.write;
    this.size = o.size;
    this.maxBytes = fileLimit(o.maxBytes);
  }

  /** A new session: a fresh id, a new file (O_EXCL, 0600) and its header. */
  static async create(o: CreateOptions): Promise<SessionWriter> {
    if (typeof o.redact !== 'function')
      throw new TypeError('SessionWriter: a redactor is required');
    const pd = (await projectDir(o.dataDir, o.root, { create: true, tighten: true }))!;
    const now = o.now ?? ((): Date => new Date());
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = newId();
      const path = join(pd.dir, `${id}.jsonl`);
      const lockPath = join(pd.dir, `${id}.lock`);
      const lock = lockOrThrow(lockPath);
      let fd: number;
      try {
        fd = openSync(
          path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | NOFOLLOW,
          0o600,
        );
      } catch (e) {
        releaseLock(lock);
        if (errno(e) === 'EEXIST') continue;
        return fail('io', `cannot create the session file (${errno(e)})`);
      }
      const w = new SessionWriter({
        id,
        fd,
        lock,
        redact: o.redact,
        now,
        write: o.writeSync ?? writeSync,
        size: 0,
        maxBytes: o.maxFileBytes,
      });
      try {
        w.writeLine(
          JSON.stringify({
            type: 'header',
            v: 1,
            id,
            cwd: pd.realRoot,
            createdAt: now().toISOString(),
            route: cleanMeta(o.route, o.redact),
            approval: cleanMeta(o.approval, o.redact),
            cliVersion: cleanMeta(o.cliVersion, o.redact),
          }),
        );
      } catch (e) {
        w.close();
        throw e;
      }
      return w;
    }
    return fail('io', 'could not find a free session id');
  }

  /** Continues an existing session of THIS project. */
  static async resume(o: ResumeOptions): Promise<SessionWriter> {
    if (typeof o.redact !== 'function')
      throw new TypeError('SessionWriter: a redactor is required');
    const id = checkId(o.id, false);
    const pd = await projectDir(o.dataDir, o.root, { create: false, tighten: true });
    if (pd === undefined) return fail('not_found', 'there is no such session in this project');
    const path = join(pd.dir, `${id}.jsonl`);
    const lockPath = join(pd.dir, `${id}.lock`);
    let before: Stats;
    try {
      before = lstatSync(path);
    } catch (e) {
      return fail(
        errno(e) === 'ENOENT' ? 'not_found' : 'io',
        'there is no such session in this project',
      );
    }
    if (!before.isFile())
      return fail('unsafe', 'the session file is a link or not a regular file; it is not used');
    const lock = lockOrThrow(lockPath);
    let fd = -1;
    try {
      try {
        fd = openSync(path, constants.O_RDWR | constants.O_APPEND | NOFOLLOW | NONBLOCK);
      } catch (e) {
        return fail(errno(e) === 'ELOOP' ? 'unsafe' : 'io', 'the session file cannot be opened');
      }
      const st = fstatSync(fd);
      if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
        return fail('unsafe', 'the session file changed while it was being opened');
      }
      checkStat(st, 'the session file');
      if (POSIX && st.nlink !== 1)
        return fail('unsafe', 'the session file has other hard links; it is not used');
      if (st.size > fileLimit(o.maxFileBytes)) return fail('too_large', SIZE_MESSAGE);
      if (POSIX && (st.mode & 0o077) !== 0) {
        try {
          fchmodSync(fd, 0o600);
        } catch {
          return fail('unsafe', 'the session file is open to other users and cannot be tightened');
        }
      }
      const head = Buffer.alloc(Math.min(st.size, HEADER_READ_BYTES));
      const n = readSync(fd, head, 0, head.length, 0);
      headerOf(head.subarray(0, n), id, pd.realRoot, st.size <= HEADER_READ_BYTES);
      const w = new SessionWriter({
        id,
        fd,
        lock,
        redact: o.redact,
        now: o.now ?? ((): Date => new Date()),
        write: o.writeSync ?? writeSync,
        size: st.size,
        maxBytes: o.maxFileBytes,
      });
      fd = -1; // owned by the writer now
      try {
        // a file that ends in a torn line: finish that line, so the next record starts on its own
        const last = Buffer.alloc(1);
        if (st.size > 0 && readSync(w.fd, last, 0, 1, st.size - 1) === 1 && last[0] !== 0x0a) {
          w.writeBytes(Buffer.from('\n'));
        }
      } catch (e) {
        w.close();
        throw e;
      }
      return w;
    } catch (e) {
      if (fd !== -1) closeSync(fd);
      releaseLock(lock);
      throw e;
    }
  }

  /**
   * Writes one record, now, in call order. Throws `SessionError` when the record is not valid or the disk
   * refuses; after a refused write the writer is broken and every later call throws (fail closed).
   */
  append(rec: SessionRecord): void {
    if (this.closed) fail('closed', 'the session log is closed');
    if (this.broken) fail('io', 'the session log is broken: an earlier write failed');
    if (!lockIsMine(this.lock)) {
      // somebody removed or replaced the lock: another process may be writing this session now
      this.broken = true;
      fail(
        'in_use',
        'the lock of this session was lost, so another frapto process may be using it; this session cannot go on',
      );
    }
    this.writeLine(this.encode(rec));
  }

  /** Makes what was appended durable. Rejects when the log is broken. */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.broken) return Promise.reject(new SessionError('io', 'the session log is broken'));
    try {
      fsyncSync(this.fd);
      return Promise.resolve();
    } catch (e) {
      this.broken = true;
      return Promise.reject(
        new SessionError('io', `the session log could not be synced (${errno(e)})`),
      );
    }
  }

  /** Closes the file and gives up the lock. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // nothing to do
    }
    releaseLock(this.lock);
  }

  private encode(rec: SessionRecord): string {
    const prepared = prepareRecord(rec, this.redact, this.now);
    const line = LS_FIX(JSON.stringify(prepared));
    // the last lock on the door: anything the per-field redaction missed. A line that no longer parses after
    // this is refused (a secret that cannot be taken out cleanly is not written).
    const clean = this.redact(line);
    if (clean === line) return line;
    try {
      JSON.parse(clean);
    } catch {
      return fail(
        'bad_record',
        'a record held a secret that could not be masked cleanly; it was not written',
      );
    }
    return clean;
  }

  private writeLine(line: string): void {
    this.writeBytes(Buffer.from(`${line}\n`, 'utf8'));
  }

  private writeBytes(buf: Buffer): void {
    if (buf.length > MAX_LINE_BYTES + 1)
      fail('too_large', 'a session record is too large to store');
    if (this.size + buf.length > this.maxBytes) {
      this.broken = true; // later, smaller records must not slip in behind the one that was refused
      fail('too_large', SIZE_MESSAGE);
    }
    try {
      let off = 0;
      while (off < buf.length) {
        const n = this.write(this.fd, buf.subarray(off));
        if (!(n > 0)) throw new Error('empty write');
        off += n;
        this.size += n;
      }
    } catch (e) {
      this.broken = true;
      fail('io', `the session log could not be written (${errno(e)}); this session cannot go on`);
    }
  }
}

// ------------------------------------------------------------------------------------------------ reading

/** The bytes of a session file, read through a descriptor that was checked (not a link, a pipe, a stranger's). */
async function readFileChecked(
  path: string,
  limit: number,
  o: { whole: boolean },
): Promise<{ data: Buffer; size: number }> {
  let before: Stats;
  try {
    before = lstatSync(path);
  } catch (e) {
    return fail(
      errno(e) === 'ENOENT' ? 'not_found' : 'io',
      'there is no such session in this project',
    );
  }
  if (!before.isFile())
    return fail('unsafe', 'the session file is a link or not a regular file; it is not used');
  let fh;
  try {
    fh = await openAsync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    return fail(errno(e) === 'ELOOP' ? 'unsafe' : 'io', 'the session file cannot be opened');
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
      return fail('unsafe', 'the session file changed while it was being opened');
    }
    checkStat(st, 'the session file');
    if (POSIX && (st.mode & 0o022) !== 0)
      return fail('unsafe', 'the session file can be written by other users');
    if (o.whole && st.size > limit)
      return fail('too_large', 'the session file is too large to open');
    const want = Math.min(st.size, limit);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: buf.subarray(0, got), size: st.size };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export interface LoadedSession {
  id: string;
  header: Header;
  history: ChatMessage[];
  /** The highest turn number in the file (an undone turn still counts: numbers are never reused). */
  turn: number;
  totalTokens: number;
  warnings: string[];
  /**
   * Where each message of `history` came from (see `HistoryTrace`): what a loop that goes on with this history
   * needs to write compaction records that a later load can replay.
   */
  trace: HistoryTrace;
  /** The summary `history` starts with, when the session was compacted. */
  summary?: SummaryState;
  /**
   * Whether untrusted (external, MCP) tool output may be in the conversation: an `mcp__` call in the whole file
   * (read before any cut to fit the context), or a summary, which may have swallowed one. Fails closed: when it
   * cannot be known it is true. The permission engine's taint rule needs this after a resume.
   */
  tainted: boolean;
}

// MCP tools, and the media tools (a provider's text and files come back through them)
const EXTERNAL_TOOL_NAME = /^(mcp__|generate_image$|generate_video$)/i;
function mayBeTainted(l: { history: ChatMessage[]; summary?: SummaryState }): boolean {
  if (l.summary !== undefined) return true;
  return l.history.some(
    (m) =>
      m.role === 'assistant' && (m.toolCalls ?? []).some((c) => EXTERNAL_TOOL_NAME.test(c.name)),
  );
}

/** Lines of `buf` as [start, end) offsets; the last one may lack its newline. */
function* lineSpans(buf: Buffer): Generator<{ start: number; end: number; torn: boolean }> {
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl === -1 ? buf.length : nl;
    if (end > pos) yield { start: pos, end, torn: nl === -1 };
    pos = end + 1;
  }
}

function replay(
  buf: Buffer,
  id: string,
  realRoot: string,
  redact: Redact | undefined,
  summaryMaxTokens: number,
): Omit<LoadedSession, 'warnings' | 'tainted'> & { warnings: string[] } {
  const header = headerOf(buf, id, realRoot, true);
  // messages in order, with the compaction and undo records applied as they come (see ReplayLog)
  const log = new ReplayLog({ summaryMaxTokens });
  const notes = new Set<string>();
  let totalTokens = 0;
  let turn = 0;
  let unreadable = 0;
  let tooLong = 0;
  let refused = 0;
  let extraHeaders = 0;
  let droppedCalls = 0;
  let damagedCompactions = 0;
  let usageNotBelieved = false;
  let undos = 0;
  let sawHeader = false;
  // what the last line of the file was, if it was bad and had no newline (a write cut short)
  let lastKind: 'unreadable' | 'tooLong' | undefined;
  for (const span of lineSpans(buf)) {
    lastKind = undefined;
    if (!sawHeader) {
      sawHeader = true; // the first line is the header, already validated
      continue;
    }
    if (span.end - span.start > MAX_LINE_BYTES) {
      tooLong++;
      if (span.torn) lastKind = 'tooLong';
      continue;
    }
    const p = parseRecord(buf.toString('utf8', span.start, span.end), redact);
    if (p.kind === 'header') {
      extraHeaders++;
    } else if (p.kind === 'invalid') {
      if (p.why === 'refused role') {
        refused++;
      } else if (p.why === 'malformed compaction' && !span.torn) {
        damagedCompactions++;
      } else {
        unreadable++;
        if (span.torn) lastKind = 'unreadable';
      }
    } else if (p.kind === 'ok') {
      for (const n of p.notes) notes.add(n);
      const r = p.rec;
      // a compaction record cannot start a turn (it is written during one that has its request in the log), so its
      // number is never taken as the session's: a forged one would otherwise move the counter
      if (r.type !== 'compaction' && r.turn > turn) turn = Math.min(r.turn, MAX_TURN);
      droppedCalls += p.droppedCalls ?? 0;
      if (r.type === 'message') {
        log.addMessage(r.message, r.turn);
      } else if (r.type === 'undo') {
        if (++undos <= MAX_UNDO_RECORDS) log.undo(r.turn);
      } else if (r.type === 'usage') {
        // the same bound the loop applies to what a provider reports: a count above it was not written by the loop
        if (isSaneCount(r.promptTokens) && isSaneCount(r.completionTokens)) {
          totalTokens = Math.min(1e12, totalTokens + r.promptTokens + r.completionTokens);
        } else {
          usageNotBelieved = true;
        }
      } else if (r.type === 'compaction') {
        // what the summariser cost counts toward the budget only when the record fits the log it is in
        if (log.compaction(r)) {
          totalTokens = Math.min(
            1e12,
            totalTokens + r.usage.promptTokens + r.usage.completionTokens,
          );
        }
      }
      // approval and event records are history for people to read; they grant nothing and are not replayed
    }
  }

  const warnings: string[] = [];
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  if (lastKind !== undefined) {
    warnings.push(
      'the last line of the session file was incomplete (the program may have been killed while writing) and was ignored',
    );
    if (lastKind === 'unreadable') unreadable--;
    else tooLong--;
  }
  if (unreadable > 0)
    warnings.push(
      `${plural(unreadable, 'line', 'lines')} of the session file were unreadable and ignored`,
    );
  if (tooLong > 0)
    warnings.push(
      `${plural(tooLong, 'line', 'lines')} of the session file were too long and ignored`,
    );
  if (refused > 0)
    warnings.push(
      `${plural(refused, 'message', 'messages')} with a role that is never stored (such as system) were ignored`,
    );
  if (droppedCalls > 0)
    warnings.push(
      `${plural(droppedCalls, 'tool call', 'tool calls')} with an unreadable id or name were ignored`,
    );
  if (damagedCompactions > 0)
    warnings.push(
      `${plural(damagedCompactions, 'compaction record', 'compaction records')} of the session file were damaged and ignored`,
    );
  if (usageNotBelieved)
    warnings.push(
      'a usage record with an impossible number of tokens was not believed and counted as zero',
    );
  if (extraHeaders > 0)
    warnings.push(
      `${plural(extraHeaders, 'extra header', 'extra headers')} in the session file were ignored`,
    );
  if (undos > MAX_UNDO_RECORDS)
    warnings.push(
      'the session file holds an unreasonable number of undo records; the extra ones were ignored',
    );
  warnings.push(...notes);

  warnings.push(...log.warnings());

  const kept = log.result();
  const repaired = repairWithOrigin(kept.history, kept.summary !== undefined);
  warnings.push(...repaired.warnings);
  // what the repair made up (a marker, the result of an interrupted call) has no record: seq 0, the turn before it
  const seqs: number[] = [];
  const turns: number[] = [];
  repaired.origin.forEach((from, i) => {
    seqs.push(from >= 0 ? kept.seqs[from]! : 0);
    turns.push(from >= 0 ? kept.turns[from]! : (turns[i - 1] ?? 0));
  });
  return {
    id,
    header,
    history: repaired.history,
    turn,
    totalTokens,
    warnings,
    trace: { nextSeq: log.messageCount + 1, seqs, turns },
    ...(kept.summary !== undefined ? { summary: kept.summary } : {}),
  };
}

function boundWarnings(w: string[]): string[] {
  if (w.length <= MAX_WARNINGS) return w;
  return [
    ...w.slice(0, MAX_WARNINGS - 1),
    `${w.length - (MAX_WARNINGS - 1)} more warnings were left out`,
  ];
}

interface Candidate {
  id: string;
  mtimeMs: number;
}

/** The session files of a project directory: names that are ids, regular files, newest update first. */
function candidates(dir: string): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const id = name.slice(0, -'.jsonl'.length);
    if (!SESSION_ID_RE.test(id)) continue;
    try {
      const st = lstatSync(join(dir, name));
      if (st.isFile()) out.push({ id, mtimeMs: st.mtimeMs });
    } catch {
      // gone meanwhile
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return out;
}

/**
 * The most recently updated session of the project whose header is its own (a file that was copied in from
 * another project, or is not a session at all, is passed over; one written by a newer frapto is an error, so a
 * downgrade does not quietly open an older session).
 */
async function newestUsable(pd: ProjectDir): Promise<string> {
  let tried = 0;
  for (const c of candidates(pd.dir)) {
    if (++tried > 50) break;
    try {
      const { data, size } = await readFileChecked(
        join(pd.dir, `${c.id}.jsonl`),
        HEADER_READ_BYTES,
        { whole: false },
      );
      headerOf(data, c.id, pd.realRoot, size <= HEADER_READ_BYTES);
      return c.id;
    } catch (e) {
      if (e instanceof SessionError && e.code === 'unsupported_version') throw e;
    }
  }
  return fail('not_found', 'there is no session of this project yet');
}

export async function loadSession(o: {
  dataDir: string;
  root: string;
  id: string | 'latest';
  /** The session's redactor, applied to what is read (a secret learned since the file was written). */
  redact?: Redact;
  /**
   * When set, only the newest turns that fit this many (estimated) tokens are returned; see `trimHistory`.
   * This is the size of the whole request: pass what the request carries besides the history (the system prompt,
   * the tool specs, room for the answer) as `reservedTokens`.
   */
  maxHistoryTokens?: number;
  reservedTokens?: number;
  /**
   * Leave out the messages numbered below this (see `HistoryTrace.seqs`), without a warning: for a caller that
   * reloads a history it already showed the person, cut at this message. A leading summary is kept.
   */
  keepFromSeq?: number;
  /**
   * The most a summary may be, in tokens (`ContextSettings.summaryMaxTokens`, default the same). A compaction record
   * whose summary a summariser with this setting could not have produced is ignored, with a warning.
   */
  summaryMaxTokens?: number;
}): Promise<LoadedSession> {
  const want = checkId(o.id, true);
  const pd = await projectDir(o.dataDir, o.root, { create: false, tighten: false });
  if (pd === undefined) return fail('not_found', 'there is no session of this project yet');
  let id = want;
  if (want === 'latest') {
    id = await newestUsable(pd);
  }
  const { data } = await readFileChecked(join(pd.dir, `${id}.jsonl`), MAX_SESSION_FILE_BYTES, {
    whole: true,
  });
  const replayed = replay(
    data,
    id,
    pd.realRoot,
    o.redact,
    o.summaryMaxTokens ?? defaultContextSettings().summaryMaxTokens,
  );
  const loaded: LoadedSession = { ...replayed, tainted: mayBeTainted(replayed) };
  if (o.keepFromSeq !== undefined) {
    // the caller already holds a history that starts at this message (an earlier load cut it to fit): what the file
    // has from before it stays out, without another word about it. A leading summary is never cut.
    const first = loaded.summary !== undefined ? 1 : 0;
    const at = loaded.trace.seqs.findIndex((n, i) => i >= first && n > 0 && n >= o.keepFromSeq!);
    if (at > first) {
      const keep = <T>(a: readonly T[]): T[] =>
        first === 1 ? [a[0]!, ...a.slice(at)] : a.slice(at);
      loaded.history = keep(loaded.history);
      loaded.trace = {
        nextSeq: loaded.trace.nextSeq,
        seqs: keep(loaded.trace.seqs),
        turns: keep(loaded.trace.turns),
      };
    }
  }
  if (o.maxHistoryTokens !== undefined) {
    const plan = trimPlan(
      loaded.history,
      o.maxHistoryTokens,
      o.reservedTokens,
      loaded.summary !== undefined,
    );
    if (plan.dropped > 0) {
      // the leading summary is never cut; the trace is cut in step with the history
      const keep = <T>(a: readonly T[]): T[] =>
        plan.summary ? [a[0]!, ...a.slice(plan.from)] : a.slice(plan.from);
      loaded.history = keep(loaded.history);
      loaded.trace = {
        nextSeq: loaded.trace.nextSeq,
        seqs: keep(loaded.trace.seqs),
        turns: keep(loaded.trace.turns),
      };
      loaded.warnings.push(
        `the oldest ${plan.dropped} messages were left out so that the conversation fits the model's context`,
      );
    }
    if (plan.overBudget) {
      loaded.warnings.push(
        'the latest turn alone is larger than the context that was allowed for it; the model may refuse the request',
      );
    }
  }
  loaded.warnings = boundWarnings(loaded.warnings);
  return loaded;
}

function previewOf(text: string): string {
  const flat = sanitizeForTerminal(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= PREVIEW_CHARS) return flat;
  let out = '';
  for (const ch of flat) {
    if (out.length + ch.length > PREVIEW_CHARS - 1) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export async function listSessions(o: {
  dataDir: string;
  root: string;
}): Promise<{ id: string; createdAt: string; preview: string }[]> {
  const pd = await projectDir(o.dataDir, o.root, { create: false, tighten: false });
  if (pd === undefined) return [];
  const out: { id: string; createdAt: string; preview: string }[] = [];
  for (const c of candidates(pd.dir).slice(0, MAX_LISTED_SESSIONS)) {
    try {
      const { data } = await readFileChecked(join(pd.dir, `${c.id}.jsonl`), HEADER_READ_BYTES, {
        whole: false,
      });
      const header = headerOf(data, c.id, pd.realRoot, data.length < HEADER_READ_BYTES);
      let preview = '';
      let first = true;
      for (const span of lineSpans(data)) {
        if (first) {
          first = false;
          continue;
        }
        if (span.torn && data.length >= HEADER_READ_BYTES) break;
        const p = parseRecord(data.toString('utf8', span.start, span.end));
        if (p.kind === 'ok' && p.rec.type === 'message' && p.rec.message.role === 'user') {
          preview = previewOf(p.rec.message.content);
          break;
        }
      }
      out.push({ id: c.id, createdAt: header.createdAt, preview });
    } catch {
      // a file that cannot be used is not listed (it says nothing about why: that would be content)
    }
  }
  return out;
}
