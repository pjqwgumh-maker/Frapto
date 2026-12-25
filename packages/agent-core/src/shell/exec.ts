// SPDX-License-Identifier: Apache-2.0
//
// The ONLY place in the CLI that starts a child process (`no-shell-interpolation.test.ts` enforces it).
//
// `execShell` runs one command text through the system shell. The command is the model's own text, shown
// verbatim to the person who approves it; nothing else is ever put into it. The shell is started with an argv
// (`/bin/sh -c <command>`, `shell: false`), in a NEW SESSION AND PROCESS GROUP (`detached`), in the given
// working directory, with exactly the environment it is given (the caller builds it with `buildChildEnv`), and
// with standard input on /dev/null (a program that waits for input reads end of file at once; having no
// controlling terminal, git / ssh / sudo cannot open /dev/tty to ask a question either).
//
// What it promises:
//  - It never returns while a process of the command's group is alive, except for a process that left the group
//    on purpose (`setsid`, a daemon): that one cannot be found from here (see "limits"). A normal end of the
//    shell, a timeout and an abort all end in: SIGTERM to the whole group, SIGKILL after `termGraceMs` for
//    whatever ignored it. Whatever the shell left running in the background is ended the same way, 200 ms
//    after the shell itself returned (`ExecResult.backgroundKilled` says it happened).
//  - It never waits on a pipe forever: a process outside the group that holds the output pipe open (a
//    `setsid` daemon) makes it give up on the pipe 200 ms after the group is gone (`pipesAbandoned`).
//  - Memory is bounded for any amount of output: stdout and stderr are decoded as UTF-8 (lossily, per stream,
//    so a character split over two reads stays whole) and merged in the order the reads arrived. At most
//    `maxCaptureBytes` are kept, as the first half and the last half, with a marker where the middle was
//    dropped. The pipes are always read to the end, so a chatty program is never blocked on a full pipe.
//  - Every timer, listener and descriptor it made is gone when it returns.
//
// Limits (documented, not fixed): a process that calls `setsid` / double-forks into a new session is not in
// the group and survives (a sandbox or cgroup is Phase 3b). If the CLI itself dies from SIGKILL nothing can
// end the groups; for `exit`, uncaught exceptions and signals the CLI handles, `killActiveShellGroups()` is
// called by an `exit` hook installed here and may be called by the CLI's own signal handlers.
//
// WINDOWS IS UNVERIFIED. The Windows branch (`ComSpec /d /s /c`, `taskkill /pid <pid> /T /F`) was written from
// the documentation and has never run; nothing here may be taken as evidence that it works there.
//
// This file imports nothing from the package on purpose: it has to load on its own (the tests start it in a
// separate Node process to check the `exit` hook).

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

export interface ExecOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  maxCaptureBytes: number;
  /** Shell to run instead of `/bin/sh` (`ComSpec` on Windows). A test seam; the tool never sets it. */
  shell?: string;
  /** SIGTERM to SIGKILL. Default 2000 ms. */
  termGraceMs?: number;
}

export interface ExecResult {
  /** The shell's exit code, or null when it was ended by a signal (see `signal`). */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** stdout and stderr in arrival order. A dropped middle part is replaced by a marker line. */
  output: string;
  /** Bytes of output that were read and not kept. */
  truncatedBytes: number;
  durationMs: number;
  /** The shell had returned but processes of its group were still running; they were ended. */
  backgroundKilled: boolean;
  /** A process outside the group still held the output pipe; the pipe was given up, later output is lost. */
  pipesAbandoned: boolean;
}

/** Why a command could not be started at all. */
export class ShellSpawnError extends Error {
  readonly kind: 'cwd' | 'shell' | 'too_long' | 'other';
  readonly code: string | undefined;
  constructor(kind: 'cwd' | 'shell' | 'too_long' | 'other', message: string, code?: string) {
    super(message);
    this.name = 'ShellSpawnError';
    this.kind = kind;
    this.code = code;
  }
}

const DEFAULT_TERM_GRACE_MS = 2_000;
/** After the shell returned: how long its group and the pipes get to finish by themselves. */
const SETTLE_MS = 200;
/** After SIGKILL: how long to wait for the group to be gone before giving up on it. */
const KILL_WAIT_MS = 1_000;
const POLL_MS = 15;
const MAX_TIMER_MS = 2_147_483_647;

const isWin = (): boolean => process.platform === 'win32';

// ---------------------------------------------------------------- live groups, ended at exit

const activeGroups = new Set<number>();
let exitHookInstalled = false;

/** SIGKILL for every command group that is still running. Safe to call from a signal handler. */
export function killActiveShellGroups(): void {
  for (const pgid of activeGroups) hardKillGroup(pgid);
  activeGroups.clear();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', killActiveShellGroups);
}

function hardKillGroup(pgid: number): void {
  if (isWin()) {
    try {
      execFile(
        'taskkill',
        ['/pid', String(pgid), '/T', '/F'],
        { windowsHide: true },
        () => undefined,
      );
    } catch {
      /* nothing more can be done */
    }
    return;
  }
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    /* gone, or not ours to signal */
  }
}

// ---------------------------------------------------------------- is anything of the group still alive?

/** Linux: members of the group in /proc that are not zombies (a zombie is dead; its parent may never reap it). */
function liveMembersFromProc(pgid: number): boolean | undefined {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return undefined;
  }
  for (const name of names) {
    const c = name.charCodeAt(0);
    if (c < 0x31 || c > 0x39) continue; // pids start with 1-9
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'latin1');
    } catch {
      continue; // gone meanwhile
    }
    const close = stat.lastIndexOf(')');
    if (close === -1) continue;
    const f = stat.slice(close + 2).split(' '); // state ppid pgrp ...
    if (Number(f[2]) === pgid && f[0] !== 'Z' && f[0] !== 'X') return true;
  }
  return false;
}

/** True while a process of the group may still be running. */
function groupAlive(pgid: number): boolean {
  if (isWin()) return false; // the Windows branch kills by tree and does not poll
  try {
    process.kill(-pgid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    const r = liveMembersFromProc(pgid);
    if (r !== undefined) return r;
  }
  return true;
}

// ---------------------------------------------------------------- capture

const utf8Length = (cp: number): number => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

/** Index into `s` (a code point boundary) of the longest prefix whose UTF-8 size is at most `bytes`. */
function prefixWithin(s: string, size: number, bytes: number): number {
  if (bytes >= size) return s.length;
  if (bytes <= 0) return 0;
  if (size === s.length) return bytes; // ASCII only
  let used = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i) as number;
    const n = utf8Length(cp);
    if (used + n > bytes) break;
    used += n;
    i += cp > 0xffff ? 2 : 1;
  }
  return i;
}

interface Piece {
  s: string;
  size: number;
}

/** Pieces are joined until they are this big, so a writer of one byte at a time does not make a million objects. */
const COALESCE_BELOW = 8192;

function append(list: Piece[], s: string, size: number): void {
  const last = list[list.length - 1];
  if (last !== undefined && last.size < COALESCE_BELOW) {
    last.s += s;
    last.size += size;
  } else {
    list.push({ s, size });
  }
}

/** The first half and the last half of what was written, in bounded memory. */
class Capture {
  private readonly headMax: number;
  private readonly tailMax: number;
  private readonly head: Piece[] = [];
  private readonly tail: Piece[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  dropped = 0;

  constructor(max: number) {
    const m = Math.max(0, Math.floor(max));
    this.headMax = Math.floor(m / 2);
    this.tailMax = m - this.headMax;
  }

  push(text: string): void {
    if (text === '') return;
    let s = text;
    let size = Buffer.byteLength(s);
    if (this.headBytes < this.headMax) {
      const room = this.headMax - this.headBytes;
      const at = prefixWithin(s, size, room);
      if (at > 0) {
        const piece = s.slice(0, at);
        const n = Buffer.byteLength(piece);
        append(this.head, piece, n);
        this.headBytes += n;
        s = s.slice(at);
        size -= n;
      }
      if (s === '') return;
    }
    append(this.tail, s, size);
    this.tailBytes += size;
    while (this.tailBytes > this.tailMax) {
      const first = this.tail[0] as Piece;
      const excess = this.tailBytes - this.tailMax;
      if (first.size <= excess) {
        this.tail.shift();
        this.tailBytes -= first.size;
        this.dropped += first.size;
      } else {
        // drop a whole number of characters from the front: at least `excess` bytes
        let at = prefixWithin(first.s, first.size, excess);
        let cut = Buffer.byteLength(first.s.slice(0, at));
        if (cut < excess && at < first.s.length) {
          const cp = first.s.codePointAt(at) as number;
          at += cp > 0xffff ? 2 : 1;
          cut = Buffer.byteLength(first.s.slice(0, at));
        }
        first.s = first.s.slice(at);
        first.size -= cut;
        this.tailBytes -= cut;
        this.dropped += cut;
      }
    }
  }

  text(): string {
    const body = this.head.map((p) => p.s).join('');
    const rest = this.tail.map((p) => p.s).join('');
    if (this.dropped === 0) return body + rest;
    const lead = body === '' || body.endsWith('\n') ? '' : '\n';
    return `${body}${lead}[... ${this.dropped} bytes of output dropped ...]\n${rest}`;
  }
}

// ---------------------------------------------------------------- the run

function spawnFailure(e: unknown, cwd: string, shell: string): ShellSpawnError {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'E2BIG')
    return new ShellSpawnError('too_long', 'the command is too long to start', code);
  if (code === 'ENOENT') {
    let cwdOk = false;
    try {
      cwdOk = statSync(cwd).isDirectory();
    } catch {
      /* missing */
    }
    return cwdOk
      ? new ShellSpawnError('shell', `the shell was not found (${shell})`, code)
      : new ShellSpawnError('cwd', 'the working directory does not exist', code);
  }
  if (code === 'ENOTDIR')
    return new ShellSpawnError('cwd', 'the working directory is not a directory', code);
  if (code === 'EACCES')
    return new ShellSpawnError(
      'other',
      'permission denied when starting the shell or entering the working directory',
      code,
    );
  return new ShellSpawnError(
    'other',
    `the command could not be started (${code ?? 'error'})`,
    code,
  );
}

export function execShell(o: ExecOptions): Promise<ExecResult> {
  const t0 = process.hrtime.bigint();
  const elapsed = (): number => Number((process.hrtime.bigint() - t0) / 1_000_000n);
  const base = (): ExecResult => ({
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
    output: '',
    truncatedBytes: 0,
    durationMs: elapsed(),
    backgroundKilled: false,
    pipesAbandoned: false,
  });
  if (!Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0) {
    return Promise.reject(new RangeError('timeoutMs must be a positive number'));
  }
  if (!Number.isFinite(o.maxCaptureBytes) || o.maxCaptureBytes < 0) {
    return Promise.reject(new RangeError('maxCaptureBytes must be a number of at least 0'));
  }
  if (o.signal.aborted) return Promise.resolve({ ...base(), aborted: true });

  const windows = isWin();
  const file =
    o.shell ?? (windows ? (o.env['ComSpec'] ?? process.env['ComSpec'] ?? 'cmd.exe') : '/bin/sh');
  const argv = windows ? ['/d', '/s', '/c', `"${o.command}"`] : ['-c', o.command];
  const termGraceMs = o.termGraceMs ?? DEFAULT_TERM_GRACE_MS;

  return new Promise<ExecResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(file, argv, {
        cwd: o.cwd,
        env: o.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, // setsid: own session and process group, no controlling terminal
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: windows,
      });
    } catch (e) {
      reject(spawnFailure(e, o.cwd, file));
      return;
    }
    const pid = child.pid;

    // The wall-clock limit. Its callback runs long after this function returned, when everything below exists.
    const timeoutTimer =
      pid === undefined
        ? undefined
        : setTimeout(
            () => {
              if (!exited) timedOut = true;
              beginTerminate();
            },
            Math.min(Math.max(1, o.timeoutMs), MAX_TIMER_MS),
          );

    const capture = new Capture(o.maxCaptureBytes);
    let lastDataAt = 0;
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const streams = [child.stdout, child.stderr];
    for (let i = 0; i < 2; i++) {
      const stream = streams[i];
      stream?.on('data', (b: Buffer) => {
        lastDataAt = Date.now();
        capture.push((decoders[i] as StringDecoder).write(b));
      });
      stream?.on('error', () => undefined); // a destroyed or broken pipe is not a reason to crash
    }

    let exited = false;
    let closed = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let exitAt = 0;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let killedAt = 0;
    let deadSince = 0;
    let backgroundKilled = false;
    let settled = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const signalGroup = (sig: NodeJS.Signals): void => {
      if (pid === undefined) return;
      if (windows) {
        try {
          execFile(
            'taskkill',
            ['/pid', String(pid), '/T', '/F'],
            { windowsHide: true },
            () => undefined,
          );
        } catch {
          /* nothing more can be done */
        }
        return;
      }
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig); // the group is not ours to signal: at least the shell
        } catch {
          /* gone */
        }
      }
    };

    const finish = (pipesAbandoned: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(pollTimer);
      o.signal.removeEventListener('abort', onAbort);
      if (pid !== undefined) activeGroups.delete(pid);
      for (const s of streams) s?.destroy();
      for (let i = 0; i < 2; i++) capture.push((decoders[i] as StringDecoder).end());
      resolve({
        exitCode: exited ? exitCode : null,
        signal: exited ? exitSignal : null,
        timedOut,
        aborted,
        output: capture.text(),
        truncatedBytes: capture.dropped,
        durationMs: elapsed(),
        backgroundKilled,
        pipesAbandoned,
      });
    };

    const beginTerminate = (): void => {
      if (terminating || settled) return;
      terminating = true;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup('SIGKILL');
        killedAt = Date.now();
        schedulePoll();
      }, termGraceMs);
      schedulePoll();
    };

    /** The state machine of the end of a run; called on every event and every POLL_MS while it is not over. */
    const check = (): void => {
      if (settled) return;
      const now = Date.now();
      if (!exited) {
        if (killedAt !== 0) {
          if (now - killedAt >= KILL_WAIT_MS)
            finish(!closed); // an un-killable shell: give up on it
          else schedulePoll();
        }
        return;
      }
      const alive = pid !== undefined && groupAlive(pid);
      if (closed && !alive) return finish(false);
      if (alive) {
        deadSince = 0;
        if (!terminating && now - exitAt >= SETTLE_MS) {
          backgroundKilled = true;
          beginTerminate();
        }
        if (killedAt !== 0 && now - killedAt >= KILL_WAIT_MS) return finish(!closed);
      } else {
        // the group is gone but the pipe is held open from outside (a process that left the group)
        if (deadSince === 0) deadSince = now;
        if (now - Math.max(deadSince, lastDataAt) >= SETTLE_MS) return finish(true);
      }
      schedulePoll();
    };

    function schedulePoll(): void {
      if (settled) return;
      clearTimeout(pollTimer);
      pollTimer = setTimeout(check, POLL_MS);
    }

    function onAbort(): void {
      if (!exited) aborted = true;
      beginTerminate();
    }

    child.on('error', (e) => {
      if (settled) return;
      if (pid === undefined) {
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(pollTimer);
        o.signal.removeEventListener('abort', onAbort);
        for (const s of streams) s?.destroy();
        reject(spawnFailure(e, o.cwd, file));
      }
    });
    child.on('exit', (code, sig) => {
      if (pid === undefined) return; // a failed start: the 'error' event reports it
      exited = true;
      exitCode = code;
      exitSignal = sig;
      exitAt = Date.now();
      check();
    });
    child.on('close', () => {
      if (pid === undefined) return;
      closed = true;
      check();
    });

    if (pid === undefined) return; // the 'error' event reports it
    activeGroups.add(pid);
    installExitHook();

    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener('abort', onAbort, { once: true });
  });
}
