// SPDX-License-Identifier: Apache-2.0
//
// The process of one MCP server (stdio). The second place in agent-core that starts a child process, next to
// `exec.ts` (`no-shell-interpolation.test.ts` enforces both). Where `execShell` runs one command text and returns,
// this starts a long-lived program, hands its pipes to the caller (the MCP client speaks JSON-RPC over them), and
// promises that it is ended: on `stop`, on an owner's end, on the host's exit.
//
// WHAT IT STARTS. An argv, never a shell string: `spawn(file, args, { shell: false, detached: true })` in a new
// session and process group, three pipes (input, output, diagnostics), no console window. The command is resolved
// HERE and started by its absolute path:
//  - a command with a `/` must be absolute (`./server`, `bin/server`, `../x/server` are refused: relative to what?
//    with the project as the working directory it would run a program of the project, which may be somebody
//    else's repository). An absolute path is the person's own configuration and is used as written.
//  - a bare name is looked up in the ABSOLUTE entries of the `PATH` of the environment given (empty and relative
//    entries are skipped, and there is no fallback `PATH`). The first match decides; one that lies inside the
//    working directory is refused, so a project directory on `PATH` cannot make a project program the server.
//
// WHAT IT GIVES. Exactly the environment it is handed, which the caller built with `buildChildEnv` (the allow
// list), the names the person passed through and the literal `env` of the server's table. Nothing else is added
// and nothing is read from this process's own environment. Two defences on top, because this is the last place
// before the program: every `FRAPTO_*` entry in the given environment is dropped (it holds the relay token and the
// host's own wiring), and `FRAPTO_CHILD_MARK` is set LAST, to the mark the caller passed (checked: 16-64 lower-case
// hex digits), so a mark in the given environment cannot be forged. The values of the environment are secrets (a
// server's API key): nothing here puts them in a message, and no message holds the arguments either.
//
// WHAT IT BOUNDS. Output: the server's standard output goes to the caller through a pipe with back-pressure (a
// caller that does not read stops the server, memory stays bounded); `maxStdoutBytes` (optional) ends a server that
// writes more than that in total and says so in `exited.outputLimit`. The line cap of the protocol is the client's.
// Standard error is ALWAYS read and thrown away except for the last 8 KiB (a ring), so a server that is chatty on
// the diagnostic stream never blocks on a full pipe. `stderrTail()` returns that ring as text with escape
// sequences, control and bidirectional-control characters removed: it is the server's own text, untrusted; the
// caller redacts it (secrets) and never puts it in the model's context raw.
//
// HOW IT ENDS (`stop`): standard input is closed (a polite server ends), `graceMs` later the group gets SIGTERM,
// `termMs` later SIGKILL; the promise is back within 1 + graceMs + termMs + 1 seconds whatever the server does. What
// "the server" means is its process group, on Linux also its session, any process whose command line holds the
// sandbox's temporary directory (the second `bwrap` of a pid namespace), and the descendants of these. When the
// server ends by itself, what it left running is killed at once (no daemon of an MCP server is wanted). With a
// sandbox the tool's own `--die-with-parent` and pid namespace help; SIGTERM does not reach the inner process
// (see task 5a), so the grace is short in effect.
//
// ORPHANS. Every live server is in a registry; `killServerGroupsOf(owner)` and `killActiveServerGroups()` end them
// (the second is the `exit` hook installed here and what the CLI's signal handlers call). After a SIGKILL of the host
// nothing runs; the mark in the environment is what `sweepOrphans` finds.
//
// WINDOWS AND MACOS ARE UNVERIFIED. Windows ends the tree with `taskkill /T /F` (written from the documentation,
// never run) and does not sandbox. Without /proc (macOS) only the process group is signalled.
//
// This file imports only `node:` modules and types: it loads on its own (a test starts it in a separate Node
// process to check the `exit` hook). So it keeps copies of the mark's name and shape (pinned equal to marker.ts by
// `duplicates.test.ts`).

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { Transform, type Readable } from 'node:stream';

const CHILD_MARK_NAME = 'FRAPTO_CHILD_MARK';
const CHILD_MARK_SHAPE = /^[0-9a-f]{16,64}$/;

/** What `spawnServer` needs of a resolved sandbox (`shell/sandbox.ts` `ResolvedSandbox` has this shape). */
export interface ServerSandbox {
  wrap(
    tmp: string,
    inner: { file: string; argv: readonly string[]; cwd: string },
  ): { file: string; argv: string[]; statusFd?: number };
}

export interface ServerSpawnOptions {
  /** The server's name in the configuration (shown in messages, so it is made printable first). */
  name: string;
  command: string;
  args: readonly string[];
  /** The private directory (made, 0700) or the project. Absolute. */
  cwd: string;
  /** The environment, built by the caller (`buildChildEnv` + passthrough + the table's `env`). Used as it is, but for the two defences above. */
  env: NodeJS.ProcessEnv;
  /** The host's mark (`shell/marker.ts`), put in the environment last. */
  mark: string;
  /** Start inside this sandbox. A temporary directory is made for the start and removed once the server is gone. */
  sandbox: ServerSandbox | undefined;
  /**
   * Directories (the project, the workspace root) that a program found by a BARE command name must not lie in,
   * by its real path (a symlink into them is refused too). The working directory is always one of them.
   */
  denyInside?: readonly string[];
  /** `killServerGroupsOf(owner)` ends the servers of this owner only. */
  owner?: object;
  /** End the server when it has written more than this many bytes of output in total. Default: no limit. */
  maxStdoutBytes?: number;
}

export interface ServerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The program could not be started after all (a missing interpreter): there was no process. */
  spawnError?: ServerSpawnError;
  /** The server was ended because it wrote more than `maxStdoutBytes`. */
  outputLimit?: true;
}

export interface ServerProcess {
  /** The pid, or undefined when no process started. */
  readonly pid: number | undefined;
  /** True when the server was started inside the sandbox tool (not a proof that the sandbox holds: that is the self-test's). */
  readonly sandboxed: boolean;
  /** The server's standard output. Read it, or the server blocks. */
  readonly stdout: Readable;
  /** Writes to the server's input; false means wait for `drain()` (or that the input is closed). */
  write(bytes: Uint8Array): boolean;
  /** Resolves true when more may be written, false when the input is closed for good. */
  drain(): Promise<boolean>;
  /** Closes the server's input (a polite server ends). */
  endStdin(): void;
  /** The last 8 KiB of the server's diagnostics, as printable text. Not redacted. */
  readonly stderrTail: () => string;
  /** Resolves once, when the process has ended and its pipes were given a moment to finish. */
  readonly exited: Promise<ServerExit>;
  /** Closes the input, waits `graceMs`, SIGTERM, waits `termMs`, SIGKILL. Always resolves; the same promise on every call. */
  stop(o?: { graceMs?: number; termMs?: number }): Promise<void>;
}

export type ServerSpawnCode =
  'enoent' | 'eacces' | 'relative_command' | 'cwd' | 'sandbox' | 'other';

export class ServerSpawnError extends Error {
  readonly code: ServerSpawnCode;
  constructor(code: ServerSpawnCode, message: string) {
    super(message);
    this.name = 'ServerSpawnError';
    this.code = code;
  }
}

export const STDERR_KEEP_BYTES = 8 * 1024;
const DEFAULT_GRACE_MS = 2_000;
const DEFAULT_TERM_MS = 2_000;
/** After SIGKILL: how long to wait for the process to be gone. */
const KILL_WAIT_MS = 1_000;
/** After the process ended: how long its pipes get to deliver what is in them. */
const DRAIN_MS = 200;
/** After the leader is gone, how long `stop` waits for the rest of its group (the kernel finishes a SIGKILL a moment later), and how often it looks. */
const GROUP_WAIT_MS = 500;
const GROUP_POLL_MS = 5;
/** The longest delay setTimeout holds (this file imports nothing of the package, so it has its own copy). */
const MAX_TIMER_MS = 2_147_483_647;

const isWin = (): boolean => process.platform === 'win32';

/** The name as one printable line (it comes from a configuration file). */
function printable(s: string, max = 64): string {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?');
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

// ---------------------------------------------------------------- the command

interface Resolved {
  file: string;
}

function isExecutableFile(path: string): 'yes' | 'no_exec' | 'missing' {
  try {
    if (!statSync(path).isFile()) return 'missing';
  } catch {
    return 'missing';
  }
  try {
    accessSync(path, constants.X_OK);
    return 'yes';
  } catch {
    return 'no_exec';
  }
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function absoluteEntries(path: string): string {
  return path
    .split(delimiter)
    .filter((d) => d !== '' && isAbsolute(d))
    .join(delimiter);
}

function resolveCommand(o: ServerSpawnOptions, name: string): Resolved {
  const fail = (code: ServerSpawnCode, why: string): never => {
    throw new ServerSpawnError(code, `MCP server "${name}": ${why}`);
  };
  const command = o.command;
  if (isWin()) return { file: command }; // UNVERIFIED: the platform resolves it
  if (command.includes('/')) {
    if (!isAbsolute(command))
      return fail(
        'relative_command',
        'the command is a relative path; use an absolute path (a relative one would run a program of the working directory)',
      );
    const st = isExecutableFile(command);
    if (st === 'missing') return fail('enoent', 'the command was not found');
    if (st === 'no_exec')
      return fail('eacces', 'the command is not executable (permission denied)');
    return { file: command };
  }
  const path = o.env['PATH'];
  let sawNonExecutable = false;
  for (const dir of (path ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue; // `.`, empty and relative entries would mean "the working directory"
    const candidate = join(dir, command);
    const st = isExecutableFile(candidate);
    if (st === 'no_exec') sawNonExecutable = true;
    if (st !== 'yes') continue;
    let real = candidate;
    try {
      real = realpathSync(candidate);
    } catch {
      /* the checks above passed a moment ago */
    }
    for (const root of [o.cwd, ...(o.denyInside ?? [])]) {
      let rootReal = root;
      try {
        rootReal = realpathSync(root);
      } catch {
        /* a root that does not exist holds nothing */
      }
      if (inside(candidate, root) || inside(real, rootReal) || inside(real, root))
        return fail(
          'relative_command',
          'the command would run a program from the working directory or the project; use an absolute path',
        );
    }
    return { file: candidate };
  }
  return sawNonExecutable
    ? fail('eacces', 'the command is not executable (permission denied)')
    : fail('enoent', 'the command was not found');
}

// ---------------------------------------------------------------- the processes of a server

interface Proc {
  pid: number;
  ppid: number;
  pgrp: number;
  sid: number;
  marked: boolean;
}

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
    if (c < 0x31 || c > 0x39) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, 'latin1');
    } catch {
      continue;
    }
    const close = stat.lastIndexOf(')');
    if (close === -1) continue;
    const f = stat.slice(close + 2).split(' '); // state ppid pgrp session
    if (f[0] === 'Z' || f[0] === 'X') continue;
    let marked = false;
    if (mark !== undefined) {
      try {
        marked = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').includes(mark);
      } catch {
        /* gone */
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

/** The live processes of the server whose leader is `leader` (see the header); undefined where /proc cannot be read. */
function serverProcesses(leader: number, leaderAlive: boolean, mark?: string): Proc[] | undefined {
  const all = scanProc(mark);
  if (all === undefined) return undefined;
  const mine = new Map<number, Proc>();
  for (const p of all) {
    if (p.pgrp === leader || p.sid === leader || p.marked || (leaderAlive && p.pid === leader))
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

function tryKill(target: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch {
    return false;
  }
}

function winKillTree(pid: number): void {
  try {
    const root = process.env['SystemRoot'] ?? process.env['SYSTEMROOT'] ?? 'C:\\Windows';
    execFile(
      `${root}\\System32\\taskkill.exe`,
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true },
      () => undefined,
    );
  } catch {
    /* nothing more can be done */
  }
}

/** Sends `sig` to the server of `leader`. Nothing is signalled when nothing of the server is alive (the pid may be somebody else's). */
function signalServer(
  leader: number,
  sig: NodeJS.Signals,
  leaderAlive: boolean,
  mark?: string,
): void {
  if (isWin()) {
    winKillTree(leader);
    return;
  }
  if (process.platform === 'linux') {
    const procs = serverProcesses(leader, leaderAlive, mark);
    if (procs !== undefined) {
      if (procs.some((p) => p.pgrp === leader)) tryKill(-leader, sig); // forks made meanwhile included
      for (const p of procs) if (p.pgrp !== leader) tryKill(p.pid, sig);
      return;
    }
  }
  if (leaderAlive) tryKill(-leader, sig);
}

// ---------------------------------------------------------------- the registry

interface Entry {
  owner: object | undefined;
  /** Ends everything of the server now (SIGKILL) and removes its temporary directory. */
  killNow(): void;
}
const active = new Set<Entry>();
let exitHookInstalled = false;

/** SIGKILL for every live server. Safe to call from a signal handler and from the `exit` hook. */
export function killActiveServerGroups(): void {
  for (const e of [...active]) e.killNow();
  active.clear();
}

/** SIGKILL for the servers started for `owner` (and no others, those without an owner included). */
export function killServerGroupsOf(owner: object): void {
  for (const e of [...active]) {
    if (e.owner !== owner) continue;
    e.killNow();
    active.delete(e);
  }
}

/** How many servers are live (a test hook: a leaked entry would later signal a reused pid). */
export function activeServerCount(): number {
  return active.size;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', killActiveServerGroups);
}

// ---------------------------------------------------------------- the diagnostics ring

const ANSI =
  /\u001b\][^\u0007\u001b\n]{0,512}(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]?/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INVISIBLE =
  /[\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;

/** Printable text from bytes the server wrote: no escape sequences, no control or bidirectional-control characters. */
function toPrintable(ring: Buffer): string {
  let start = 0;
  while (start < ring.length && ((ring[start] as number) & 0xc0) === 0x80) start++; // the rest of a character cut off at the front
  const text = new TextDecoder('utf-8').decode(ring.subarray(start));
  return text
    .replace(ANSI, '')
    .replace(/\t/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROLS, '')
    .replace(INVISIBLE, '');
}

// ---------------------------------------------------------------- spawnServer

function failure(code: ServerSpawnCode, name: string, why: string): ServerSpawnError {
  return new ServerSpawnError(code, `MCP server "${name}": ${why}`);
}

function startError(e: unknown, name: string): ServerSpawnError {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT')
    return failure(
      'enoent',
      name,
      'the command, its interpreter or the working directory was not found',
    );
  if (code === 'EACCES') return failure('eacces', name, 'could not be started (permission denied)');
  if (code === 'ENOTDIR') return failure('cwd', name, 'the working directory is not a directory');
  return failure(
    'other',
    name,
    `could not be started (${typeof code === 'string' ? printable(code, 16) : 'error'})`,
  );
}

export function spawnServer(o: ServerSpawnOptions): ServerProcess {
  const name = printable(typeof o.name === 'string' ? o.name : '?');
  if (typeof o.command !== 'string' || o.command === '' || o.command.includes('\0'))
    throw failure('other', name, 'the command is empty or not usable');
  if (!Array.isArray(o.args) || o.args.some((a) => typeof a !== 'string' || a.includes('\0')))
    throw failure('other', name, 'an argument is not usable');
  if (typeof o.cwd !== 'string' || o.cwd.includes('\0') || !isAbsolute(o.cwd))
    throw failure('cwd', name, 'the working directory is not an absolute path');
  if (typeof o.mark !== 'string' || !CHILD_MARK_SHAPE.test(o.mark))
    throw failure('other', name, 'the process mark is not valid');
  if (
    o.maxStdoutBytes !== undefined &&
    !(Number.isFinite(o.maxStdoutBytes) && o.maxStdoutBytes >= 0)
  )
    throw failure('other', name, 'the output limit is not a number');
  try {
    if (!statSync(o.cwd).isDirectory()) throw new Error('not a directory');
  } catch {
    throw failure('cwd', name, 'the working directory does not exist or is not a directory');
  }

  const resolved = resolveCommand(o, name);

  // The environment: as given, without any FRAPTO_ entry or unusable entry, then the mark.
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(o.env)) {
    if (
      typeof v !== 'string' ||
      v.includes('\0') ||
      k === '' ||
      k.includes('=') ||
      k.includes('\0')
    )
      continue;
    if (k.toUpperCase().startsWith('FRAPTO_')) continue;
    // `.`, empty and relative PATH entries would mean "the working directory" to a program that looks things up
    // itself (`#!/usr/bin/env node`): they are not passed on
    env[k] = k === 'PATH' && !isWin() ? absoluteEntries(v) : v;
  }
  env[CHILD_MARK_NAME] = o.mark;

  // The sandbox wraps the argv; its temporary directory is made here and removed whatever happens.
  let file = resolved.file;
  let argv: string[] = [...o.args];
  let tmp: string | undefined;
  let statusFd: number | undefined;
  const removeTmp = (): void => {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  };
  if (o.sandbox !== undefined) {
    try {
      if (isWin()) throw new Error('no sandbox on this platform');
      tmp = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-srv-')));
      const w = o.sandbox.wrap(tmp, { file, argv, cwd: o.cwd });
      file = w.file;
      argv = w.argv;
      statusFd = w.statusFd;
      if (statusFd !== undefined && statusFd !== 3) throw new Error('unsupported status fd');
    } catch {
      removeTmp();
      // never the server without the sandbox that was asked for
      throw failure(
        'sandbox',
        name,
        'the sandbox could not be set up, so the server was not started',
      );
    }
  }
  const sandboxMark = tmp;

  installExitHook();
  let child: ChildProcess;
  try {
    child = spawn(file, argv, {
      cwd: o.cwd,
      env,
      stdio: statusFd === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
      shell: false,
      windowsHide: true,
    });
  } catch (e) {
    removeTmp();
    throw startError(e, name);
  }
  const pid = child.pid;
  const sandboxed = o.sandbox !== undefined;

  // ---- output: back-pressure, and an optional total cap
  const limit = o.maxStdoutBytes ?? 0;
  let outTotal = 0;
  let overflow = false;
  const stdout = new Transform({
    highWaterMark: 64 * 1024,
    transform(chunk: Buffer, _enc, cb) {
      if (overflow) return cb();
      outTotal += chunk.length;
      if (limit > 0 && outTotal > limit) {
        overflow = true;
        setImmediate(() => endNow());
        return cb();
      }
      cb(null, chunk);
    },
  });
  child.stdout?.on('error', () => undefined);
  if (child.stdout) child.stdout.pipe(stdout);
  else stdout.end();

  // ---- diagnostics: always read, last STDERR_KEEP_BYTES kept
  let ring: Buffer = Buffer.alloc(0);
  child.stderr?.on('data', (b: Buffer) => {
    if (b.length >= STDERR_KEEP_BYTES) ring = Buffer.from(b.subarray(b.length - STDERR_KEEP_BYTES));
    else {
      const joined = Buffer.concat([ring, b]);
      ring =
        joined.length > STDERR_KEEP_BYTES
          ? joined.subarray(joined.length - STDERR_KEEP_BYTES)
          : joined;
    }
  });
  child.stderr?.on('error', () => undefined);
  // the sandbox's own status pipe is read and dropped (a full pipe would block the tool)
  const statusStream =
    statusFd === undefined ? undefined : (child.stdio[3] as Readable | null | undefined);
  statusStream?.on('data', () => undefined);
  statusStream?.on('error', () => undefined);

  // ---- input
  const stdin = child.stdin;
  let inputClosed = false;
  const drainWaiters: ((ok: boolean) => void)[] = [];
  const closeInput = (): void => {
    inputClosed = true;
    for (const w of drainWaiters.splice(0)) w(false);
  };
  stdin?.on('error', closeInput); // EPIPE: the server is gone, which is not the host's crash
  stdin?.on('close', closeInput);
  stdin?.on('drain', () => {
    for (const w of drainWaiters.splice(0)) w(true);
  });
  if (stdin === null || stdin === undefined) inputClosed = true;

  // ---- lifecycle
  let leaderAlive = pid !== undefined;
  let finished = false;
  let result: ServerExit | undefined;
  let resolveExited!: (r: ServerExit) => void;
  const exited = new Promise<ServerExit>((r) => (resolveExited = r));
  let drainTimer: NodeJS.Timeout | undefined;
  let closed = false;
  let stopPromise: Promise<void> | undefined;

  const entry: Entry = {
    owner: o.owner,
    killNow: () => {
      if (pid !== undefined) signalServer(pid, 'SIGKILL', leaderAlive, sandboxMark);
      if (pid === undefined || !leaderAlive) removeTmp();
    },
  };
  if (pid !== undefined) active.add(entry);

  const settle = (): void => {
    if (finished || result === undefined) return;
    finished = true;
    clearTimeout(drainTimer);
    resolveExited({
      ...result,
      ...(overflow ? { outputLimit: true as const } : {}),
    });
  };
  const endNow = (): void => {
    if (pid !== undefined && !finished) signalServer(pid, 'SIGKILL', leaderAlive, sandboxMark);
  };

  child.on('error', (e) => {
    if (pid !== undefined) return; // a failed kill or a broken pipe: the 'exit' event tells the rest
    // no process was ever made (a missing interpreter): nothing to kill, nothing to wait for
    leaderAlive = false;
    active.delete(entry);
    removeTmp();
    closeInput();
    child.stdout?.destroy();
    child.stderr?.destroy();
    result = { code: null, signal: null, spawnError: startError(e, name) };
    settle();
  });
  child.on('exit', (code, signal) => {
    leaderAlive = false;
    // what the server left running is not wanted: end it now, while its group is still found by the group id
    signalServer(pid as number, 'SIGKILL', false, sandboxMark);
    active.delete(entry);
    removeTmp();
    result = { code, signal };
    if (closed) settle();
    else drainTimer = setTimeout(settle, DRAIN_MS);
  });
  child.on('close', () => {
    closed = true;
    closeInput();
    if (result !== undefined) settle();
  });

  const waitFor = (ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), Math.min(Math.max(0, ms), MAX_TIMER_MS));
      void exited.then(() => {
        clearTimeout(t);
        resolve(true);
      });
    });

  /** Something of the server is still alive (a zombie is not). */
  const groupAlive = (): boolean => {
    if (pid === undefined) return false;
    if (process.platform === 'linux') {
      const procs = serverProcesses(pid, leaderAlive, sandboxMark);
      if (procs !== undefined) return procs.length > 0;
    }
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const doStop = async (grace: number, term: number): Promise<void> => {
    if (!finished) {
      try {
        if (stdin && !stdin.writableEnded && !stdin.destroyed) stdin.end();
      } catch {
        /* closed */
      }
      let done = await waitFor(grace);
      if (!done && pid !== undefined) {
        signalServer(pid, 'SIGTERM', leaderAlive, sandboxMark);
        done = await waitFor(term);
      }
      if (!done && pid !== undefined) {
        signalServer(pid, 'SIGKILL', leaderAlive, sandboxMark);
        await waitFor(KILL_WAIT_MS);
      }
    }
    // the leader is gone, its group may still be dying: `stop` answers when nothing of it is left (bounded)
    if (pid !== undefined && !isWin()) {
      const until = Date.now() + GROUP_WAIT_MS;
      while (groupAlive() && Date.now() < until) {
        signalServer(pid, 'SIGKILL', leaderAlive, sandboxMark);
        await new Promise<void>((r) => setTimeout(r, GROUP_POLL_MS));
      }
    }
    // the process is gone (or given up on): nothing may stay registered or on disk
    active.delete(entry);
    if (!leaderAlive) removeTmp();
    // the pipes had their moment; what is still open is closed so no descriptor outlives the server
    child.stdout?.destroy();
    child.stderr?.destroy();
    statusStream?.destroy();
    stdin?.destroy();
  };

  return {
    pid,
    sandboxed,
    stdout,
    write(bytes: Uint8Array): boolean {
      if (
        stdin === null ||
        stdin === undefined ||
        inputClosed ||
        stdin.destroyed ||
        stdin.writableEnded
      )
        return false;
      try {
        return stdin.write(bytes);
      } catch {
        closeInput();
        return false;
      }
    },
    drain(): Promise<boolean> {
      if (stdin === null || stdin === undefined || inputClosed || stdin.destroyed)
        return Promise.resolve(false);
      if (!stdin.writableNeedDrain) return Promise.resolve(true);
      return new Promise((r) => drainWaiters.push(r));
    },
    endStdin(): void {
      try {
        if (stdin && !stdin.writableEnded && !stdin.destroyed) stdin.end();
      } catch {
        /* closed */
      }
    },
    stderrTail: () => toPrintable(ring),
    exited,
    stop(opts?: { graceMs?: number; termMs?: number }): Promise<void> {
      if (stopPromise === undefined) {
        const g = opts?.graceMs ?? DEFAULT_GRACE_MS;
        const t = opts?.termMs ?? DEFAULT_TERM_MS;
        stopPromise = doStop(
          Number.isFinite(g) ? g : DEFAULT_GRACE_MS,
          Number.isFinite(t) ? t : DEFAULT_TERM_MS,
        );
      }
      return stopPromise;
    },
  };
}
