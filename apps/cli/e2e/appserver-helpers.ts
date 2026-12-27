// SPDX-License-Identifier: Apache-2.0
//
// Support for the app-server end-to-end tests: the built bundle's `frapto app-server` as a child process, spoken to
// through the REAL Node transport of @frapto/app-server-client, with every byte of its standard output and standard
// error kept for the tests to inspect.
import {
  AppServerClient,
  type ApprovalDecision,
  type ApprovalRequest,
  type ClientOptions,
  type ProtocolError,
  type SessionEvent,
  type Transport,
  type TransportCloseInfo,
  type Turn,
  type TurnCompleted,
} from '@frapto/app-server-client';
import { spawnAppServer, type AppServerProcess } from '@frapto/app-server-client/node';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  bundlePath,
  disposeAll,
  findProcesses,
  registerChild,
  registerCleanup,
  scanForSecrets,
  scanText,
  until,
  type Hit,
  type Stack,
} from './helpers.ts';

/** These tests read /proc to prove that no process is left: they run on Linux only (CI runs them on ubuntu-latest). */
export const LINUX = process.platform === 'linux';

export interface StartOptions {
  stack: Stack;
  cwd?: string;
  /** Added to the allow-listed environment (PATH, HOME, TMPDIR, FRAPTO_HOME, LANG). `undefined` removes a name. */
  env?: Record<string, string | undefined>;
  /** Flags after `app-server`. */
  args?: string[];
}

export interface Closed {
  info: TransportCloseInfo;
}

export interface AppServerRun {
  /** The pid of the `frapto app-server` process (found through /proc: the transport does not expose it). */
  pid: number;
  /** The child mark the server was started with (`FRAPTO_CHILD_MARK`; what `sweepOrphans` looks for). */
  mark: string;
  /** Every byte the server wrote to standard output, since it started. */
  stdoutBytes(): Buffer;
  /** Everything the (sanitised) standard error iterator delivered. */
  stderr(): string;
  /** Resolves with how the transport closed (exit code, when it exited). */
  closed: Promise<TransportCloseInfo>;
  hasClosed(): boolean;
  /** The last line of standard output may be cut (the server was killed, or left with output still queued). */
  allowCutLast: boolean;
  /** Writes raw bytes to the server's standard input. */
  rawWrite(bytes: Uint8Array | string): boolean;
  /** Ends the server's standard input (EOF). */
  endStdin(): void;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): void;
  /** The `kill` of the process by signal name, through the OS (SIGHUP is not offered by the transport). */
  signal(name: NodeJS.Signals): void;
  /** A connected client over the same transport. Only one client per server. */
  client(o?: Partial<ClientOptions> & { decide?: Decide }): Promise<AppServerClient>;
  /** The notifications and requests the client dropped or refused. */
  protocolErrors: ProtocolError[];
  /** The approvals the client was asked, in order. */
  approvals: ApprovalRequest[];
}

export type Decide = (
  r: ApprovalRequest,
  signal: AbortSignal,
) => Promise<ApprovalDecision> | ApprovalDecision;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // a BOM is kept (and fails below)

/** The processes of this test process that are `frapto app-server` (children of the vitest worker). */
export function appServerChildren(): number[] {
  const out: number[] = [];
  if (!LINUX) return out;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (rest[0] === 'Z' || Number(rest[1]) !== process.pid) continue;
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'latin1');
      if (cmd.includes(bundlePath()) && cmd.includes('app-server')) out.push(Number(name));
    } catch {
      /* gone */
    }
  }
  return out;
}

const claimed = new Set<number>();
const runs = new Set<{ stdoutBytes(): Buffer; allowCutLast: boolean }>();
const killers = new Set<() => void>();
/** Server pids that were started and have not closed yet, and the temp trees of the stacks they ran in. */
const livePids = new Set<number>();
/** Servers whose buffers a self-test polluted on purpose: their stdout is not checked at the end. */
const planted = new Set<object>();
const bases = new Set<string>();

export async function startAppServer(o: StartOptions): Promise<AppServerRun> {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
  for (const [k, v] of Object.entries(o.stack.env(o.env))) if (v !== undefined) env[k] = v;
  const proc: AppServerProcess = spawnAppServer({
    command: process.execPath,
    args: [bundlePath(), 'app-server', ...(o.args ?? [])],
    env,
    cwd: o.cwd ?? o.stack.base,
  });
  const pid = await until('the app-server process', 10_000, () =>
    appServerChildren().find((p) => !claimed.has(p)),
  );
  claimed.add(pid);
  livePids.add(pid);
  bases.add(o.stack.base);

  const out: Buffer[] = [];
  let err = '';
  let onData: ((c: Uint8Array) => void) | undefined;
  let onClose: ((i: TransportCloseInfo) => void) | undefined;
  const early: Uint8Array[] = [];
  let closeInfo: TransportCloseInfo | undefined;
  let resolveClosed!: (i: TransportCloseInfo) => void;
  const closed = new Promise<TransportCloseInfo>((r) => (resolveClosed = r));
  const raw = proc.transport;
  raw.onData((c) => {
    out.push(Buffer.from(c));
    if (onData) onData(c);
    else early.push(c.slice());
  });
  raw.onClose((i) => {
    livePids.delete(pid);
    closeInfo = i;
    resolveClosed(i);
    onClose?.(i);
  });
  void (async () => {
    for await (const chunk of proc.stderr) err += chunk;
  })();

  const tee: Transport = {
    write: (c) => raw.write(c),
    onData(cb) {
      onData = cb;
      while (early.length > 0) cb(early.shift() as Uint8Array);
    },
    onClose(cb) {
      onClose = cb;
      if (closeInfo !== undefined) cb(closeInfo);
    },
    onDrain: (cb) => raw.onDrain(cb),
    close: () => raw.close(),
  };

  const run: AppServerRun = {
    pid,
    mark: proc.childMark,
    stdoutBytes: () => Buffer.concat(out),
    stderr: () => err,
    closed,
    hasClosed: () => closeInfo !== undefined,
    allowCutLast: false,
    rawWrite: (b) => raw.write(typeof b === 'string' ? Buffer.from(b) : b),
    endStdin: () => raw.close(),
    kill: (s) => proc.kill(s),
    signal: (name) => process.kill(pid, name),
    protocolErrors: [],
    approvals: [],
    async client(co = {}) {
      const { decide, ...rest } = co;
      return AppServerClient.connect(tee, {
        clientInfo: { name: 'e2e', version: '1' },
        onProtocolError: (e) => void run.protocolErrors.push(e),
        onApprovalRequest: async (req, signal) => {
          run.approvals.push(req);
          return decide ? decide(req, signal) : 'reject';
        },
        ...rest,
      });
    },
  };
  runs.add(run);
  const kill = (): void => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  };
  killers.add(kill);
  registerCleanup(kill);
  void closed.then(() => {
    killers.delete(kill);
  });
  return run;
}

export interface RawServer {
  pid: number;
  child: ChildProcess;
  stdoutBytes(): Buffer;
  stderr(): string;
  allowCutLast: boolean;
  /** Complete lines received so far (counted as they arrive: cheap for a flood). */
  lineCount(): number;
  /** Resolves when the process and its pipes are closed. */
  closed: Promise<void>;
  /** Resolves when the process is gone (its code, or the signal that ended it). */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  hasExited(): boolean;
  /** TEST HOOK for the scan's self-test: puts bytes into the very buffer the scans read (stdout or stderr). */
  plant(stream: 'stdout' | 'stderr', bytes: string): void;
  /** Writes, waiting for the pipe to drain (a reader that does not read stalls this). */
  write(data: Uint8Array | string): Promise<void>;
  endStdin(): void;
  pauseStdout(): void;
  resumeStdout(): void;
  /** Frames received so far (whole lines only). */
  frames(): Record<string, unknown>[];
  /** Sends one request and waits for the response with its id. */
  rpc(method: string, params: unknown, id?: number | string): Promise<Record<string, unknown>>;
  /** Waits for a frame the predicate accepts (never sleeps to synchronise). */
  waitFrame(
    what: string,
    pred: (f: Record<string, unknown>) => boolean,
    ms?: number,
  ): Promise<Record<string, unknown>>;
}

/**
 * The server on plain pipes, for what the client transport cannot do: write bytes the client would never write, stop
 * reading its output, or read nothing at all. Same environment as `startAppServer`.
 */
export function startRawServer(o: StartOptions): RawServer {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
  for (const [k, v] of Object.entries(o.stack.env(o.env))) if (v !== undefined) env[k] = v;
  const child = spawn(process.execPath, [bundlePath(), 'app-server', ...(o.args ?? [])], {
    cwd: o.cwd ?? o.stack.base,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  registerChild(child);
  bases.add(o.stack.base);
  if (child.pid !== undefined) {
    claimed.add(child.pid);
    livePids.add(child.pid);
    child.once('exit', () => livePids.delete(child.pid as number));
  }
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let exited = false;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    },
  );
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let lines = 0;
  child.stdout?.on('data', (b: Buffer) => {
    out.push(b);
    for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) lines++;
  });
  child.stderr?.on('data', (b: Buffer) => err.push(b));
  child.stdin?.on('error', () => undefined);
  let nextId = 1;
  const framesOf2 = (): Record<string, unknown>[] => {
    const text = Buffer.concat(out).toString('utf8');
    const end = text.lastIndexOf('\n');
    if (end < 0) return [];
    const frames: Record<string, unknown>[] = [];
    for (const l of text.slice(0, end).split('\n'))
      try {
        frames.push(JSON.parse(l) as Record<string, unknown>);
      } catch {
        /* a bad line is the clean-stdout check's business */
      }
    return frames;
  };
  const raw: RawServer = {
    pid: child.pid ?? 0,
    child,
    stdoutBytes: () => Buffer.concat(out),
    stderr: () => Buffer.concat(err).toString('latin1'), // every raw byte, no cut, no sanitising
    plant: (stream, bytes) => {
      planted.add(raw);
      (stream === 'stdout' ? out : err).push(Buffer.from(bytes, 'latin1'));
    },
    allowCutLast: false,
    lineCount: () => lines,
    closed,
    exit,
    hasExited: () => exited,
    write(data) {
      return new Promise<void>((resolve) => {
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed || !stdin.writable) return resolve();
        if (stdin.write(data)) return resolve();
        const done = (): void => {
          stdin.off('drain', done);
          stdin.off('close', done);
          resolve();
        };
        stdin.once('drain', done);
        stdin.once('close', done);
      });
    },
    endStdin: () => void child.stdin?.end(),
    pauseStdout: () => void child.stdout?.pause(),
    resumeStdout: () => void child.stdout?.resume(),
    frames: framesOf2,
    async waitFrame(what, pred, ms = 30_000) {
      return until(what, ms, () => framesOf2().find(pred));
    },
    async rpc(method, params, id = nextId++) {
      await raw.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return raw.waitFrame(`the answer to ${method}`, (f) => f['id'] === id && !('method' in f));
    },
  };
  runs.add(raw);
  return raw;
}

/** The result of a successful answer; a test that expected success fails with the error's code (never its text). */
export function resultOf(frame: Record<string, unknown>): Record<string, unknown> {
  if (frame['error'] !== undefined)
    throw new Error(`error answer ${String((frame['error'] as { code?: unknown }).code)}`);
  return frame['result'] as Record<string, unknown>;
}

/** Every line of `bytes` is one JSON object with `jsonrpc: "2.0"`; the whole of the bytes is judged, none is skipped. */
export function assertCleanStdout(bytes: Buffer, o: { allowCutLast?: boolean } = {}): string[] {
  const problems: string[] = [];
  if (bytes.length === 0) return problems;
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return ['standard output is not UTF-8'];
  }
  const lines = text.split('\n');
  const last = lines.pop() as string;
  if (last !== '' && o.allowCutLast !== true)
    problems.push('standard output ends without a newline');
  lines.forEach((l, i) => {
    // exact NDJSON: LF only, nothing around the object (a BOM, a CR or padding is a failure)
    if (l.includes('\r') || l !== l.trim() || l.startsWith('\ufeff')) {
      problems.push(`line ${i + 1} is not exact NDJSON (BOM, CR or padding)`);
      return;
    }
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      problems.push(`line ${i + 1} is not JSON`);
      return;
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      problems.push(`line ${i + 1} is not an object`);
    else if ((v as { jsonrpc?: unknown }).jsonrpc !== '2.0')
      problems.push(`line ${i + 1} has no jsonrpc 2.0`);
  });
  return problems;
}

/** The parsed frames of a clean standard output. */
export const framesOf = (bytes: Buffer): Record<string, unknown>[] =>
  bytes
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

export interface Collected {
  events: SessionEvent[];
  completed: TurnCompleted;
}

/** Reads a turn to its end. */
export async function collect(turn: Turn): Promise<Collected> {
  const events: SessionEvent[] = [];
  for await (const e of turn.events) events.push(e);
  return { events, completed: await turn.completed };
}

export const names = (events: SessionEvent[]): string[] => events.map((e) => e.method);

/** Every pid whose `/proc/<pid>/cmdline` holds `marker`, after giving a dying process a moment to be reaped. */
export async function noProcess(marker: string, ms = 10_000): Promise<number[]> {
  try {
    await until('no process with the marker', ms, () => findProcesses(marker).length === 0);
  } catch {
    /* reported by the return value */
  }
  return findProcesses(marker);
}

/** The processes whose working directory is inside a temp tree of this run (what a shell of a session leaves behind). */
export function orphansIn(dirs: Iterable<string>): number[] {
  const out: number[] = [];
  if (!LINUX) return out;
  const roots = [...dirs];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') continue;
      const cwd = readlinkSync(`/proc/${name}/cwd`);
      if (roots.some((r) => cwd === r || cwd.startsWith(r + '/'))) out.push(Number(name));
    } catch {
      /* gone, or not ours */
    }
  }
  return out;
}

/** Kills what is left of the shells the servers of this test started (and reports how many it had to). */
export function sweepOrphans(): number {
  const left = orphansIn(bases);
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  return left.length;
}

const gone = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return true;
  }
};

/**
 * The shared `afterEach`. A server is first asked to leave (SIGTERM: it ends its sessions and kills its shell groups),
 * and only a server that does not is killed; then every process still working inside the test's temp tree (a shell
 * that outlived a SIGKILLed or failed test) is swept. It then fails when a server was left, or when any stdout was not
 * clean. Failing tests are cleaned up the same way.
 */
export async function disposeAppServers(): Promise<void> {
  let left: number[] = [];
  const dirty: string[] = [];
  let disposeError: unknown;
  try {
    for (const pid of livePids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
    try {
      await until('the servers to leave', 10_000, () => [...livePids].every(gone));
    } catch {
      /* the killers below deal with it */
    }
    for (const k of [...killers]) k();
    killers.clear();
    sweepOrphans();
    // a stack that cannot be disposed must not skip the checks below (nor hide behind them)
    try {
      await disposeAll();
    } catch (e) {
      disposeError = e;
    }
    try {
      left = await until('every app-server to be gone', 10_000, () =>
        appServerChildren().length === 0 ? [] : undefined,
      );
    } catch {
      left = appServerChildren();
    }
    for (const r of runs) {
      if (planted.has(r)) continue;
      const problems = assertCleanStdout(r.stdoutBytes(), { allowCutLast: r.allowCutLast });
      if (problems.length > 0) dirty.push(...problems.slice(0, 3));
    }
  } finally {
    runs.clear();
    planted.clear();
    claimed.clear();
    livePids.clear();
    bases.clear();
  }
  if (disposeError !== undefined) throw disposeError;
  if (dirty.length > 0) throw new Error(`standard output was not clean: ${dirty.join('; ')}`);
  if (left.length > 0) throw new Error(`app-server processes were left behind: ${left.join(',')}`);
}

export interface Feeds {
  stdout: Buffer;
  /** Raw bytes, not the sanitised and bounded iterator of the client transport. */
  stderr: string;
  /** The directories the CLI writes under (sessions, audit log, trust store, config). */
  home: string;
}

/** Looks for the needles in every place a secret could leave the process: stdout, raw stderr, and the files. */
export function scanFeeds(f: Feeds, needles: string[]): { hits: Hit[]; filesScanned: number } {
  const hits = [
    ...scanText('stdout', f.stdout.toString('latin1'), needles),
    ...scanText('stderr', f.stderr, needles),
  ];
  const files = scanForSecrets(
    [join(f.home, 'data'), join(f.home, 'config')],
    needles,
    (p) => /relay\.db/.test(p) || p === join(f.home, 'config', 'config.toml'),
  );
  return { hits: [...hits, ...files.hits], filesScanned: files.filesScanned };
}
