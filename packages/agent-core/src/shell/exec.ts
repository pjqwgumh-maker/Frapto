// SPDX-License-Identifier: Apache-2.0
//
// The ONLY place in the CLI that starts a child process (`no-shell-interpolation.test.ts` enforces it).
//
// `execShell` runs one command text through the system shell. The command is the model's own text, shown
// verbatim to the person who approves it; nothing else is ever put into it. The shell is started with an argv
// (`/bin/sh -c -- <command>`, `shell: false`), in a NEW SESSION AND PROCESS GROUP (`detached`), in the given
// working directory, with exactly the environment it is given (the caller builds it with `buildChildEnv`), and
// with standard input on /dev/null (a program that waits for input reads end of file at once; having no
// controlling terminal, git / ssh / sudo cannot open /dev/tty to ask a question either).
//
// What it promises:
//  - THE CALL ALWAYS RETURNS, within a bound that does not depend on what any process does: a timeout or an
//    abort sends SIGTERM to the command, SIGKILL after `termGraceMs` (2 s by default), waits at most
//    KILL_WAIT_MS (1 s) for the processes to be gone, and once nothing of the command is left it gives the
//    output pipes at most DRAIN_MS (400 ms) however much a process outside the command keeps writing. So the
//    call is back within about timeout + termGrace + 1 s (an unkillable process in uninterruptible sleep) and,
//    for everything that can be killed, within timeout + termGrace + 0.5 s. Nothing it waits for is extended
//    by output.
//  - What "the command" means: the shell's process group, and on Linux also every process of the shell's
//    SESSION (a program that calls `setpgid`, like GNU `timeout`, leaves the group but not the session) and,
//    while the shell is still alive, every descendant of those (found through /proc, so a `setsid` child of a
//    live shell is found as well). These are SIGTERMed, SIGKILLed after the grace, and whatever the shell left
//    running in the background is ended the same way 200 ms after the shell returned
//    (`ExecResult.backgroundKilled`).
//  - What it cannot find: a process that called `setsid` AND was orphaned before the kill (a daemon: the
//    double fork) belongs to no group, session or live parent of the command. If it keeps the output pipe
//    open the pipe is given up and `pipesAbandoned` says so; if it closed the pipe nothing here can know it
//    exists. Where there is no /proc (macOS) only the process group is signalled. With `sandbox` (shell/sandbox.ts)
//    the command runs in bubblewrap's own pid namespace, which ends whatever it started when it ends; the
//    steps above are still all taken. A cgroup is not used.
//  - Memory is bounded for any amount of output: stdout and stderr are decoded as UTF-8 (lossily, per stream,
//    so a character split over two reads stays whole) and merged in the order the reads arrived. At most
//    `maxCaptureBytes` are kept, as the first half and the last half, with a marker where the middle was
//    dropped. The pipes are always read to the end, so a chatty program is never blocked on a full pipe.
//  - No signal is sent to a group that is gone (a pid may be reused once nothing of the command is left):
//    every signal is preceded by a look at /proc, and a finished call has no timer and no registry entry left.
//  - Every timer, listener and descriptor it made is gone when it returns.
//
// If the CLI itself dies from SIGKILL nothing can end the groups; for `exit`, uncaught exceptions and signals
// the CLI handles, `killActiveShellGroups()` is called by an `exit` hook installed here and must be called by
// the CLI's own SIGINT / SIGTERM / SIGHUP handlers (with no handler, a signal ends the CLI and leaves the
// commands running).
//
// WINDOWS IS UNVERIFIED. The Windows branch (`%SystemRoot%\System32\cmd.exe /d /s /c`, `taskkill /pid <pid>
// /T /F`) was written from the documentation and has never run; nothing here may be taken as evidence that it
// works there. In particular nothing ends background processes after a NORMAL end of the shell on Windows.
//
// This file imports nothing from the package on purpose: it has to load on its own (the tests start it in a
// separate Node process to check the `exit` hook).

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// These two are the same as CHILD_MARK_VAR / isChildMark in marker.ts (this file imports nothing from the package; a
// test pins that they agree).
const CHILD_MARK_NAME = 'FRAPTO_CHILD_MARK';
const CHILD_MARK_SHAPE = /^[0-9a-f]{16,64}$/;

function withChildMark(env: NodeJS.ProcessEnv, mark: string | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out[CHILD_MARK_NAME];
  if (mark !== undefined && CHILD_MARK_SHAPE.test(mark)) out[CHILD_MARK_NAME] = mark;
  return out;
}

/**
 * What `execShell` needs of a resolved sandbox (`shell/sandbox.ts` `ResolvedSandbox` has exactly this shape; the type
 * is kept here so this file still imports nothing of the package): turn the command to start into the sandbox
 * tool's own command, given the call's private temporary directory.
 */
export interface SandboxRun {
  wrap(
    tmp: string,
    inner: { file: string; argv: readonly string[]; cwd: string },
  ): { file: string; argv: string[]; statusFd?: number };
}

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
  /**
   * Whoever started the command (a session's runtime). `killShellGroupsOf(owner)` ends only its commands, so that a
   * program with several sessions can end one without ending the shells of the others.
   */
  owner?: object;
  /**
   * The mark of the host (`shell/marker.ts`), put in the shell's environment as `FRAPTO_CHILD_MARK` AFTER the
   * environment given above is taken, so that a host that was killed (SIGKILL) can find what it left behind. Not
   * a secret. Anything that is not 16-64 lower-case hex digits is ignored (nothing is set), and a
   * `FRAPTO_CHILD_MARK` already in `env` is dropped: the caller's environment cannot set the mark.
   */
  childMark?: string;
  /**
   * Run the command inside this sandbox: the shell's argv is wrapped by `sandbox.wrap`, with a temporary directory made
   * for this call (it appears as /tmp inside) and removed when the call is over, however it ended. The process
   * group, the stop procedure (SIGTERM, SIGKILL, the /proc walk) and the output limits are exactly the same; the
   * sandbox tool's own `--die-with-parent` and pid namespace only help them. If the sandbox cannot be set up or
   * started the call is REJECTED: the command is never run unsandboxed instead. Not set: nothing changes.
   */
  sandbox?: SandboxRun;
}

export interface ExecResult {
  /** The shell's exit code, or null when it was ended by a signal (see `signal`). */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** stdout and stderr in arrival order. A dropped middle part is replaced by a marker line. */
  output: string;
  /** Bytes of output that were read and not kept (about that many when `truncatedApprox`). */
  truncatedBytes: number;
  /** The output was not valid UTF-8, so `truncatedBytes` is scaled from the decoded size: about, not exact. */
  truncatedApprox: boolean;
  durationMs: number;
  /** The shell had returned but processes of its group were still running; they were ended. */
  backgroundKilled: boolean;
  /** A process outside the command still held the output pipe; the pipe was given up, later output is lost. */
  pipesAbandoned: boolean;
  /** Pids of processes of the command that were still alive when the call returned (Linux; normally empty). */
  survivors: number[];
  /**
   * The command ran inside the sandbox AND the sandbox said so: bubblewrap reports `exit-code` on its status pipe only
   * after the command it started has ended, so a setup failure (a mount that cannot be made, a vanished path) is
   * never counted. A wrapper without a status pipe (seatbelt) is counted once it was started. false: no sandbox was
   * asked for, or it did not confirm the command (see `sandboxUnconfirmed`).
   */
  sandboxed: boolean;
  /** A sandbox was asked for and did NOT confirm that the command ran inside it: the result may be its own failure. */
  sandboxUnconfirmed: boolean;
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
/** After SIGKILL: how long to wait for the command to be gone before giving up on it. */
const KILL_WAIT_MS = 1_000;
/** Nothing of the command is left but a process outside it holds the pipe: at most this long, whatever it writes. */
const DRAIN_MS = 400;
/** ... and it may stop earlier when the pipe has been quiet this long (and SETTLE_MS have passed). */
/** The longest delay setTimeout holds. This file imports nothing but node: modules (a test loads it bare, with node), so it keeps its own copy. */
const MAX_TIMER_MS = 2_147_483_647;
const QUIET_MS = 100;
/** The poll interval starts here and grows to POLL_MAX_MS, so a slow /proc scan is not repeated every few ms. */
const POLL_MIN_MS = 15;
const POLL_MAX_MS = 100;

const isWin = (): boolean => process.platform === 'win32';

// ---------------------------------------------------------------- the processes of a command

interface Proc {
  pid: number;
  ppid: number;
  pgrp: number;
  sid: number;
  /** Its argv holds the call's sandbox mark exactly (see `commandProcesses`). */
  marked: boolean;
}

/** Linux: every live process (zombies are dead: their parent may never reap them) with its group and session. */
function scanProc(mark: string | undefined): Proc[] | undefined {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const out: Proc[] = [];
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
    const f = stat.slice(close + 2).split(' '); // state ppid pgrp session ...
    if (f[0] === 'Z' || f[0] === 'X') continue;
    let marked = false;
    if (mark !== undefined) {
      try {
        marked = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').includes(mark);
      } catch {
        /* gone, or not readable */
      }
    }
    out.push({
      pid: Number(name),
      ppid: Number(f[1]),
      pgrp: Number(f[2]),
      sid: Number(f[3]),
      marked,
    });
  }
  return out;
}

/**
 * The live processes of the command whose shell is `leader`: the members of its group, of its session (the
 * shell started it with setsid; `setpgid` does not leave it), the shell itself while it is alive, and the
 * descendants of any of these (while their parent lives). `undefined` where /proc cannot be read.
 *
 * `mark` is for a sandboxed command: its argument list holds the call's own temporary directory, which is unique.
 * Processes whose argv has it as one argument are part of the command wherever they are. The reason: bubblewrap's
 * `--unshare-pid` makes a second bwrap process (init of the new pid namespace, in a session of its own) that ignores
 * SIGTERM, and if the first one is ended before that one has set its die-with-parent, it is left behind with no
 * group, session or parent of the command to find it by.
 */
function commandProcesses(leader: number, shellAlive: boolean, mark?: string): Proc[] | undefined {
  const all = scanProc(mark);
  if (all === undefined) return undefined;
  const mine = new Map<number, Proc>();
  for (const p of all) {
    if (p.pgrp === leader || p.sid === leader || p.marked || (shellAlive && p.pid === leader))
      mine.set(p.pid, p);
  }
  if (mine.size === 0) return [];
  const children = new Map<number, Proc[]>();
  for (const p of all) {
    const list = children.get(p.ppid);
    if (list === undefined) children.set(p.ppid, [p]);
    else list.push(p);
  }
  const queue = [...mine.values()];
  for (let i = 0; i < queue.length; i++) {
    for (const k of children.get((queue[i] as Proc).pid) ?? []) {
      if (k.pid === process.pid || mine.has(k.pid)) continue;
      mine.set(k.pid, k);
      queue.push(k);
    }
  }
  return [...mine.values()];
}

/** True while any process of the command may still be running. */
function commandAlive(leader: number, shellAlive: boolean, mark?: string): boolean {
  if (isWin()) return false; // the Windows branch kills by tree and does not poll
  if (process.platform === 'linux') {
    const r = commandProcesses(leader, shellAlive, mark);
    if (r !== undefined) return r.length > 0;
  }
  try {
    process.kill(-leader, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  return true;
}

function winSystem32(name: string, env: NodeJS.ProcessEnv): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? process.env['SystemRoot'] ?? 'C:\\Windows';
  return `${root}\\System32\\${name}`;
}

function winKillTree(pid: number): void {
  try {
    execFile(
      winSystem32('taskkill.exe', process.env),
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true },
      () => undefined,
    );
  } catch {
    /* nothing more can be done */
  }
}

function tryKill(target: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch {
    return false; // gone, or not ours to signal
  }
}

/**
 * Sends `sig` to the command of `leader`; false when there was nothing to send it to. Nothing is signalled
 * when nothing of the command is alive: the pid may belong to somebody else by now.
 */
function signalCommand(
  leader: number,
  sig: NodeJS.Signals,
  shellAlive: boolean,
  mark?: string,
): boolean {
  if (isWin()) {
    winKillTree(leader);
    return true;
  }
  if (process.platform === 'linux') {
    const procs = commandProcesses(leader, shellAlive, mark);
    if (procs !== undefined) {
      let any = false;
      if (procs.some((p) => p.pgrp === leader)) any = tryKill(-leader, sig) || any; // new forks included
      for (const p of procs) if (p.pgrp !== leader) any = tryKill(p.pid, sig) || any;
      return any;
    }
  }
  return tryKill(-leader, sig);
}

// ---------------------------------------------------------------- live commands, ended at exit

interface Active {
  owner: object | undefined;
  /** The sandbox mark of the call (its temporary directory), if it runs in a sandbox. */
  mark: string | undefined;
  /** The shell has been reaped (its pid no longer names it). */
  exited: boolean;
}
const activeGroups = new Map<number, Active>();
let exitHookInstalled = false;

/** SIGKILL for every command that is still running. Safe to call from a signal handler. */
export function killActiveShellGroups(): void {
  for (const [pid, a] of activeGroups) signalCommand(pid, 'SIGKILL', !a.exited, a.mark);
  activeGroups.clear();
}

/** SIGKILL for the commands that were started for `owner` (and no others, those without an owner included). */
export function killShellGroupsOf(owner: object): void {
  for (const [pid, a] of activeGroups) {
    if (a.owner !== owner) continue;
    signalCommand(pid, 'SIGKILL', !a.exited, a.mark);
    activeGroups.delete(pid);
  }
}

/** How many commands are running right now (a test hook: a leaked entry would later signal a reused pid). */
export function activeShellGroupCount(): number {
  return activeGroups.size;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', killActiveShellGroups);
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
  /** Bytes (decoded size) ever pushed. */
  total = 0;

  constructor(max: number) {
    const m = Math.max(0, Math.floor(max));
    this.headMax = Math.floor(m / 2);
    this.tailMax = m - this.headMax;
  }

  push(text: string): void {
    if (text === '') return;
    let s = text;
    let size = Buffer.byteLength(s);
    this.total += size;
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

  /** The kept text; `count` is what the marker says was dropped (`approx`: the number is scaled, not exact). */
  text(count: number = this.dropped, approx = false): string {
    const body = this.head.map((p) => p.s).join('');
    const rest = this.tail.map((p) => p.s).join('');
    if (this.dropped === 0) return body + rest;
    const lead = body === '' || body.endsWith('\n') ? '' : '\n';
    return `${body}${lead}[... ${approx ? 'about ' : ''}${count} bytes of output dropped ...]\n${rest}`;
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
    truncatedApprox: false,
    durationMs: elapsed(),
    backgroundKilled: false,
    pipesAbandoned: false,
    survivors: [],
    sandboxed: false,
    sandboxUnconfirmed: o.sandbox !== undefined,
  });
  if (!Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0) {
    return Promise.reject(new RangeError('timeoutMs must be a positive number'));
  }
  if (!Number.isFinite(o.maxCaptureBytes) || o.maxCaptureBytes < 0) {
    return Promise.reject(new RangeError('maxCaptureBytes must be a number of at least 0'));
  }
  if (typeof o.cwd !== 'string' || o.cwd === '' || o.cwd.includes('\0')) {
    // an empty path would silently mean "the directory of the CLI"
    return Promise.reject(new ShellSpawnError('cwd', 'the working directory is not a usable path'));
  }
  if (o.signal.aborted) return Promise.resolve({ ...base(), aborted: true });

  const windows = isWin();
  const file = o.shell ?? (windows ? winSystem32('cmd.exe', o.env) : '/bin/sh');
  // `--` ends the options of sh: a command that starts with a dash is still a command
  const argv = windows ? ['/d', '/s', '/c', `"${o.command}"`] : ['-c', '--', o.command];
  const termGraceMs = o.termGraceMs ?? DEFAULT_TERM_GRACE_MS;

  // The sandbox wraps the shell's argv. Its temporary directory is made here and removed whatever happens.
  let launchFile = file;
  let launchArgv = argv;
  let sandboxTmp: string | undefined;
  let statusFd: number | undefined;
  const removeTmp = (): void => {
    if (sandboxTmp !== undefined) rmSync(sandboxTmp, { recursive: true, force: true });
    sandboxTmp = undefined;
  };
  if (o.sandbox !== undefined) {
    try {
      if (windows) throw new Error('no sandbox on this platform');
      sandboxTmp = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-sbx-')));
      const w = o.sandbox.wrap(sandboxTmp, { file, argv, cwd: o.cwd });
      launchFile = w.file;
      launchArgv = w.argv;
      statusFd = w.statusFd;
      if (statusFd !== undefined && statusFd !== 3) throw new Error('unsupported status fd');
    } catch {
      removeTmp();
      // never the command without the sandbox that was asked for
      return Promise.reject(
        new ShellSpawnError('other', 'the sandbox could not be set up, so the command was not run'),
      );
    }
  }

  return new Promise<ExecResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(launchFile, launchArgv, {
        cwd: o.cwd,
        env: withChildMark(o.env, o.childMark),
        stdio:
          statusFd === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
        detached: true, // setsid: own session and process group, no controlling terminal
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: windows,
      });
    } catch (e) {
      reject(spawnFailure(e, o.cwd, launchFile));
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
    let rawBytes = 0;
    let lastDataAt = 0;
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const streams = [child.stdout, child.stderr];
    for (let i = 0; i < 2; i++) {
      const stream = streams[i];
      stream?.on('data', (b: Buffer) => {
        lastDataAt = Date.now();
        rawBytes += b.length;
        capture.push((decoders[i] as StringDecoder).write(b));
      });
      stream?.on('error', () => undefined); // a destroyed or broken pipe is not a reason to crash
    }

    // The sandbox's own report (bubblewrap `--json-status-fd`): `exit-code` comes only after the command ended there.
    let statusText = '';
    const statusStream =
      statusFd === undefined ? undefined : (child.stdio[3] as NodeJS.ReadableStream | null);
    statusStream?.on('data', (b: Buffer) => {
      if (statusText.length < 4096) statusText += b.toString('utf8');
    });
    statusStream?.on('error', () => undefined);
    const confirmed = (): boolean =>
      statusFd === undefined ? pid !== undefined : /"exit-code"\s*:\s*\d+/.test(statusText);

    const entry: Active = { exited: false, owner: o.owner, mark: sandboxTmp };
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
    let pollMs = POLL_MIN_MS;

    const signalCommandNow = (sig: NodeJS.Signals): void => {
      if (pid === undefined) return;
      const sent = signalCommand(pid, sig, !exited, entry.mark);
      if (!sent && !exited && !windows) {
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
      let survivors: number[] = [];
      if (pid !== undefined) {
        activeGroups.delete(pid);
        if (
          !windows &&
          process.platform === 'linux' &&
          (pipesAbandoned || killedAt !== 0 || !exited)
        ) {
          survivors = (commandProcesses(pid, !exited, entry.mark) ?? []).map((p) => p.pid);
        }
      }
      for (const s of streams) s?.destroy();
      (statusStream as { destroy?: () => void } | null | undefined)?.destroy?.();
      for (let i = 0; i < 2; i++) capture.push((decoders[i] as StringDecoder).end());
      // Invalid UTF-8 decodes to more bytes than it came in as: say "about" and scale the count back.
      const approx = capture.total !== rawBytes && capture.total > 0;
      const dropped = approx
        ? Math.round((capture.dropped * rawBytes) / capture.total)
        : capture.dropped;
      resolve({
        exitCode: exited ? exitCode : null,
        signal: exited ? exitSignal : null,
        timedOut,
        aborted,
        output: capture.text(dropped, approx && capture.dropped > 0),
        truncatedBytes: dropped,
        truncatedApprox: approx && capture.dropped > 0,
        durationMs: elapsed(),
        backgroundKilled,
        pipesAbandoned,
        survivors,
        sandboxed: o.sandbox !== undefined && confirmed(),
        sandboxUnconfirmed: o.sandbox !== undefined && !confirmed(),
      });
    };

    const beginTerminate = (): void => {
      if (terminating || settled) return;
      terminating = true;
      pollMs = POLL_MIN_MS;
      signalCommandNow('SIGTERM');
      killTimer = setTimeout(() => {
        // No SIGKILL for a command that is already gone: its pid may have been reused.
        if (pid !== undefined && (!exited || commandAlive(pid, false, entry.mark)))
          signalCommandNow('SIGKILL');
        killedAt = Date.now();
        pollMs = POLL_MIN_MS;
        schedulePoll();
      }, termGraceMs);
      schedulePoll();
    };

    /**
     * The state machine of the end of a run; called on every event and from a poll while it is not over. Every
     * branch that waits has a deadline that output cannot move.
     */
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
      const alive = pid !== undefined && commandAlive(pid, false, entry.mark);
      if (!alive && pid !== undefined) activeGroups.delete(pid); // nothing left that the exit hook could signal
      if (closed && !alive) return finish(false);
      if (alive) {
        deadSince = 0;
        if (!terminating && now - exitAt >= SETTLE_MS) {
          backgroundKilled = true;
          beginTerminate();
        }
        if (killedAt !== 0 && now - killedAt >= KILL_WAIT_MS) return finish(!closed);
      } else {
        // Nothing of the command is left but the pipe is held open from outside (a process that left for good).
        // It gets a moment to say its last words, never longer than DRAIN_MS however much it keeps writing.
        if (deadSince === 0) deadSince = now;
        const since = now - deadSince;
        const quiet = now - Math.max(deadSince, lastDataAt) >= QUIET_MS;
        if (since >= DRAIN_MS || (since >= SETTLE_MS && quiet)) return finish(true);
      }
      schedulePoll();
    };

    function schedulePoll(): void {
      if (settled) return;
      clearTimeout(pollTimer);
      pollTimer = setTimeout(check, pollMs);
      pollMs = Math.min(POLL_MAX_MS, Math.ceil(pollMs * 1.7));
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
        reject(spawnFailure(e, o.cwd, launchFile));
      }
    });
    child.on('exit', (code, sig) => {
      if (pid === undefined) return; // a failed start: the 'error' event reports it
      exited = true;
      entry.exited = true;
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
    activeGroups.set(pid, entry);
    installExitHook();

    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener('abort', onAbort, { once: true });
  }).finally(removeTmp);
}

// ---------------------------------------------------------------- a small look at a program

export interface ProbeResult {
  /** The exit code; null when the program was ended by a signal or never started. */
  exitCode: number | null;
  /** Kept output, at most PROBE_MAX_BYTES each. */
  stdout: string;
  stderr: string;
  /** The program outlived `timeoutMs` and was killed. */
  timedOut: boolean;
  /** The program could not be started (not found, not executable, ...). */
  spawnFailed: boolean;
}

const PROBE_MAX_BYTES = 64 * 1024;
/** The probe's PATH: system directories only. Never the caller's PATH, which a project or a variable can steer. */
const PROBE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/** After the program exited: how long its output pipes get to close (a grandchild may hold them). */
const PROBE_DRAIN_MS = 200;

/**
 * Runs `file` with `argv` (no shell, no standard input) and reports how it ended. For the sandbox self-test and
 * its tests: a short look at one program, never a command of the model. The environment is only a fixed `PATH`, so
 * nothing of the caller's environment (tokens included) reaches the program. The program runs in its own process
 * group, and a timeout (or too much output) SIGKILLs the WHOLE group: a grandchild does not outlive the call.
 * It never throws.
 */
export function runProbe(
  file: string,
  argv: readonly string[],
  timeoutMs: number,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const windows = isWin();
    let child: ChildProcess;
    try {
      child = spawn(file, [...argv], {
        env: { PATH: PROBE_PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !windows, // its own group, so that the group can be ended
        shell: false,
        windowsHide: true,
      });
    } catch {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnFailed: true });
      return;
    }
    const pid = child.pid;
    const chunks: Buffer[][] = [[], []];
    const sizes = [0, 0];
    let timedOut = false;
    let exited = false;
    let exitCode: number | null = null;
    let done = false;
    let drainTimer: NodeJS.Timeout | undefined;

    const killGroup = (): void => {
      if (pid === undefined || exited) return; // after the exit the pid may name somebody else
      try {
        if (windows) child.kill('SIGKILL');
        else process.kill(-pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    };
    const finish = (spawnFailed: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      for (const st of [child.stdout, child.stderr]) st?.destroy();
      const text = (i: number): string =>
        Buffer.concat(chunks[i] as Buffer[])
          .subarray(0, PROBE_MAX_BYTES)
          .toString('utf8');
      resolve({ exitCode, stdout: text(0), stderr: text(1), timedOut, spawnFailed });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    [child.stdout, child.stderr].forEach((st, i) => {
      st?.on('data', (b: Buffer) => {
        const room = PROBE_MAX_BYTES - (sizes[i] as number);
        if (room > 0) {
          (chunks[i] as Buffer[]).push(b.subarray(0, room));
          sizes[i] = (sizes[i] as number) + Math.min(b.length, room);
        }
        if (b.length > room) killGroup(); // more than is ever kept: stop the program (and what it started)
      });
      st?.on('error', () => undefined);
    });
    child.on('error', () => {
      if (pid === undefined) finish(true);
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = typeof code === 'number' ? code : null;
      drainTimer = setTimeout(() => finish(false), PROBE_DRAIN_MS);
    });
    child.on('close', () => finish(false));
  });
}
