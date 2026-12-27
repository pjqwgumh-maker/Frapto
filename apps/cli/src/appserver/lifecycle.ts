// SPDX-License-Identifier: Apache-2.0
//
// The process around the app-server: standard input in, standard output out, and the ways it ends.
//
//   stdin (bytes) -> LineSplitter -> RpcPeer -> AppServer.handle           (a request is read only while there is room)
//   AppServer / RpcPeer -> FrameWriter -> the stdout sink (hygiene.ts)      (the only writer of standard output)
//
// It ends, once, in this order: (1) new requests are refused (-32013) (2) every turn is aborted (3) every question
// that waits is answered "no" (4) every session is closed (its shell groups killed, its log and journal closed)
// (5) what the client has not been sent yet is flushed, for at most 3 seconds (6) the exit code. All of it within 5
// seconds: after that the process is told to leave whatever is still going on.
//
// Exit codes: 0 the client went away (EOF, a broken pipe, a signal, a parent that died) or asked for the shutdown;
// 5 the connection was ended on purpose (the client broke the protocol over and over, stopped reading, or the server's
// own notifications failed their checks); 1 an internal error (standard input or output failed in another way).
import {
  createDisplay,
  killActiveServerGroups,
  killActiveShellGroups,
  type Redactor,
} from '@frapto/agent-core';
import {
  FrameWriter,
  LineSplitter,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
  MAX_QUEUE_BYTES,
  RpcPeer,
  serverMethodSpecs,
  type ByteSink,
  type LineEvent,
  type PeerClock,
  type PeerFatalReason,
  type RpcPeerOptions,
} from '@frapto/app-server-protocol';
import type { CliArgs } from '../args.ts';
import { EXIT, STOP_SIGNALS, signalExitCode, type StopSignal } from '../exit.ts';
import {
  AppServer,
  SERVER_HANDLER_TIMEOUT_MS,
  SERVER_PEER_LIMITS,
  type AppServerOptions,
  type ComposeFor,
  type FatalReason,
} from './server.ts';

/** Standard input as the server needs it: events and flow control (a Node `Readable` is one). */
export interface StdinLike {
  on(event: string, fn: (...args: unknown[]) => void): unknown;
  removeListener(event: string, fn: (...args: unknown[]) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

export interface StopProc {
  on(event: StopSignal, fn: () => void): unknown;
  removeListener(event: StopSignal, fn: () => void): unknown;
  /** Ends the process at once (the second signal; the deadline). */
  exit(code: number): void;
}

export interface AppServerIo {
  stdin: StdinLike;
  /** The only way to standard output (see hygiene.ts). */
  sink: ByteSink;
  /** An error of standard output that came after the write (EPIPE). */
  onStdoutError(fn: (e: unknown) => void): void;
  /** Standard error: given whole lines (with the newline). */
  stderr(text: string): void;
  proc: StopProc;
  clock?: PeerClock;
  /** Is this process there? Default: `process.kill(pid, 0)`. */
  parentAlive?(pid: number): boolean;
  /** Kills the shell command groups of the whole process. Default: killActiveShellGroups. */
  killShells?(): void;
  /**
   * Kills the MCP server groups of the whole process at once. Default: killActiveServerGroups. Only the forced ends use
   * it (a second signal, the shutdown deadline); a clean end lets each session stop its own servers politely.
   */
  killServers?(): void;
  /**
   * Called when the server gave up on a client that does not read (its output is lost anyway): the process must leave
   * now, because the writes waiting in standard output would keep it alive. Not called after a normal end.
   */
  abandon?(code: number): void;
}

export interface RunAppServerOptions {
  io: AppServerIo;
  args: CliArgs;
  env: Record<string, string | undefined>;
  version: string;
  redact: Redactor;
  composeFor: ComposeFor;
  home?: string;
  discover?: AppServerOptions['discover'];
  /** Every answer to an approval, for the audit log. */
  audit?: AppServerOptions['audit'];
  /** Tests only. */
  tune?: {
    server?: Partial<AppServerOptions>;
    peerLimits?: Partial<NonNullable<RpcPeerOptions['limits']>>;
    writer?: { maxQueueBytes?: number };
  };
}

/** The whole shutdown, and how long the flush of the last notifications may take. */
export const SHUTDOWN_DEADLINE_MS = 5_000;
export const FLUSH_DEADLINE_MS = 3_000;
export const PARENT_CHECK_MS = 2_000;
/** What the frame writer may hold before the server's notifications wait in the outbox instead (where deltas join). */
export const WRITE_HIGH_WATER_BYTES = 65_536;

const realClock: PeerClock = {
  setTimeout: (cb, ms) => {
    const t = setTimeout(cb, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

const BROKEN_PIPE = new Set([
  'EPIPE',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
]);
const METHOD_WORD = /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/;

const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim();

export const defaultParentAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it is there, it is somebody else's
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export function runAppServer(o: RunAppServerOptions): Promise<number> {
  const { io } = o;
  const clock = io.clock ?? realClock;
  const killShells = io.killShells ?? killActiveShellGroups;
  const killServers = io.killServers ?? killActiveServerGroups;
  /** The forced ends: everything the process started goes at once. */
  const killAll = (): void => {
    try {
      killShells();
    } finally {
      killServers();
    }
  };
  const settings = o.args.appServer;
  if (settings === undefined) throw new TypeError('runAppServer needs the app-server arguments');
  const debug = o.args.debug || o.env['FRAPTO_DEBUG'] === '1';
  const display = createDisplay(o.redact);
  const encoder = new TextEncoder();
  const limits = { ...SERVER_PEER_LIMITS, ...o.tune?.peerLimits };

  /** One line for the operator, redacted, made of fixed words (never a message, a path or text of a peer). */
  const say = (line: string): void => {
    try {
      io.stderr(`${display.render(oneLine(line)).slice(0, 500)}\n`);
    } catch {
      // standard error is not ours to repair
    }
  };

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => {
    resolveDone = r;
  });
  let exitCode: number = EXIT.ok;
  let ending = false;
  let finished = false;
  let flushWaiter: (() => void) | undefined;
  let deadlineTimer: unknown;
  let parentTimer: unknown;
  let firstSignal: StopSignal | undefined;
  let flushWanted = true;

  // ------------------------------------------------------------------------------------------------ the writing side
  const sink: ByteSink = {
    write: (chunk) => io.sink.write(chunk),
    onDrain: (cb) =>
      io.sink.onDrain(() => {
        cb(); // the writer sends what it holds
        server.flush(); // then the server hands over what waited in its outbox
        if (flushWaiter !== undefined && flushed()) flushWaiter();
      }),
  };
  const writer = new FrameWriter({
    sink,
    maxLineBytes: MAX_LINE_BYTES_OUT,
    maxQueueBytes: o.tune?.writer?.maxQueueBytes ?? MAX_QUEUE_BYTES,
    onOverflow: () => {
      say('frapto: the client stopped reading; ending the connection');
      end('write_overflow', EXIT.protocol, { flush: false });
    },
    onError: (e) => stdoutBroken(e),
  });
  const flushed = (): boolean => writer.queuedBytes === 0 && server.outboxStats.queuedItems === 0;

  const stdoutBroken = (e: unknown): void => {
    const code = (e as { code?: unknown } | null)?.code;
    // nothing more is written to a stream that failed (the sessions are still closed, quietly)
    writer.close();
    if (typeof code === 'string' && BROKEN_PIPE.has(code)) {
      // the client closed its end: the same as the end of its input
      end('disconnected', EXIT.ok, { flush: false });
    } else {
      say('frapto: error: standard output failed');
      end('fatal', EXIT.error, { flush: false });
    }
  };
  io.onStdoutError(stdoutBroken);

  // ------------------------------------------------------------------------------------------- the peer and the server
  const peer = new RpcPeer({
    role: 'server',
    write: (msg, opts) => writer.send(msg, opts),
    onRequest: async (method, params, ctx) => {
      try {
        if (debug) {
          let size = 0;
          try {
            size = JSON.stringify(params)?.length ?? 0;
          } catch {
            // not measurable: 0
          }
          say(
            `frapto: debug: request ${METHOD_WORD.test(method) ? method : 'unknown'} (${size} bytes)`,
          );
        }
        const result = await server.handle(method, params, ctx);
        // the answer is written by the peer right after this returns; the process leaves after it
        if (method === 'shutdown') queueMicrotask(() => end('client', EXIT.ok));
        return result;
      } finally {
        // the peer frees the slot a moment after this returns: look again once it has
        schedulePump();
      }
    },
    onNotification: () => undefined,
    limits,
    onFatal: (reason: PeerFatalReason) => {
      say(
        reason === 'write_overflow'
          ? 'frapto: the client stopped reading; ending the connection'
          : reason === 'handlers_stuck'
            ? 'frapto: requests stopped being answered; ending the connection'
            : 'frapto: too many protocol errors; ending the connection',
      );
      end(reason, EXIT.protocol, { flush: reason !== 'write_overflow' });
    },
    methods: serverMethodSpecs(),
    notifications: new Map(),
    clock,
    handlerTimeoutMs: SERVER_HANDLER_TIMEOUT_MS,
  });
  const server: AppServer = new AppServer({
    peer,
    env: o.env,
    ...(o.home !== undefined ? { home: o.home } : {}),
    version: o.version,
    composeFor: o.composeFor,
    limits: {
      maxSessions: settings.maxSessions,
      approvalTimeoutMs: settings.approvalTimeoutSec * 1000,
    },
    redact: o.redact,
    clock,
    ...(o.discover !== undefined ? { discover: o.discover } : {}),
    onFatal: (reason: FatalReason) => {
      // the server has ended every session already; the process follows (a client that stopped reading is not waited for)
      end('fatal', EXIT.protocol, { flush: reason !== 'outbox_overflow' });
    },
    writable: () => writer.queuedBytes < WRITE_HIGH_WATER_BYTES,
    stderr: say,
    ...(o.audit !== undefined ? { audit: o.audit } : {}),
    ...o.tune?.server,
  });

  // ------------------------------------------------------------------------------------------------ the reading side
  const splitter = new LineSplitter({ maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: MAX_JSON_DEPTH });
  let queue: LineEvent[] = [];
  let head = 0;
  let paused = false;

  /** Hands the peer what was read, while it has room; stops reading from standard input while it has not. */
  function pump(): void {
    if (ending) return;
    while (head < queue.length && peer.stats.inflight < limits.maxInflight) {
      const ev = queue[head]!;
      queue[head++] = undefined as never;
      peer.receive(ev);
      if (ending) return;
    }
    if (head >= queue.length) {
      queue = [];
      head = 0;
    }
    const wait = head < queue.length || peer.stats.inflight >= limits.maxInflight;
    if (wait && !paused) {
      paused = true;
      io.stdin.pause();
    } else if (!wait && paused) {
      paused = false;
      io.stdin.resume();
    }
  }

  let pumpScheduled = false;
  function schedulePump(): void {
    if (pumpScheduled || ending) return;
    pumpScheduled = true;
    setImmediate(() => {
      pumpScheduled = false;
      pump();
    });
  }

  const onData = (...args: unknown[]): void => {
    if (ending) return;
    const chunk = args[0];
    let bytes: Uint8Array;
    if (chunk instanceof Uint8Array) bytes = chunk;
    else if (typeof chunk === 'string') bytes = encoder.encode(chunk);
    else {
      say('frapto: error: standard input gave something that is not bytes');
      end('fatal', EXIT.error);
      return;
    }
    let events: LineEvent[];
    try {
      events = splitter.push(bytes);
    } catch {
      say('frapto: error: standard input could not be read');
      end('fatal', EXIT.error);
      return;
    }
    for (const ev of events) queue.push(ev);
    pump();
  };
  const onEof = (): void => {
    if (!ending) {
      // a complete last line without its newline is a request too
      try {
        for (const ev of splitter.end()) queue.push(ev);
      } catch {
        // nothing more to read
      }
      pump();
    }
    end('eof', EXIT.ok);
  };
  const onInError = (): void => {
    say('frapto: error: standard input failed');
    end('fatal', EXIT.error);
  };
  io.stdin.on('data', onData);
  io.stdin.on('end', onEof);
  io.stdin.on('close', onEof);
  io.stdin.on('error', onInError);

  // ------------------------------------------------------------------------------------------------------- signals
  const handlers = new Map<StopSignal, () => void>();
  for (const sig of STOP_SIGNALS) {
    const fn = (): void => {
      if (firstSignal === undefined) {
        firstSignal = sig;
        end('signal', EXIT.ok);
      } else if (sig === firstSignal) {
        // the same signal again: do not wait for the clean stop (another one, SIGTERM then SIGHUP from a process
        // manager, is the same request and changes nothing)
        try {
          killAll();
        } finally {
          io.proc.exit(signalExitCode(sig));
          finish(signalExitCode(sig));
        }
      }
    };
    handlers.set(sig, fn);
    io.proc.on(sig, fn);
  }

  // ------------------------------------------------------------------------------------------------ the parent
  const parentPid = settings.parentPid;
  if (parentPid !== undefined) {
    const alive = io.parentAlive ?? defaultParentAlive;
    const watch = (): void => {
      parentTimer = clock.setTimeout(() => {
        parentTimer = undefined;
        let up = true;
        try {
          up = alive(parentPid);
        } catch {
          up = true;
        }
        if (up) watch();
        else end('eof', EXIT.ok);
      }, PARENT_CHECK_MS);
    };
    watch();
  }

  // ------------------------------------------------------------------------------------------------- the ending
  function finish(code: number, abandoned = false): void {
    if (finished) return;
    finished = true;
    if (deadlineTimer !== undefined) clock.clearTimeout(deadlineTimer);
    if (parentTimer !== undefined) clock.clearTimeout(parentTimer);
    deadlineTimer = parentTimer = undefined;
    io.stdin.removeListener('data', onData);
    io.stdin.removeListener('end', onEof);
    io.stdin.removeListener('close', onEof);
    io.stdin.removeListener('error', onInError);
    for (const [sig, fn] of handlers) io.proc.removeListener(sig, fn);
    resolveDone(code);
    if (abandoned) {
      try {
        io.abandon?.(code);
      } catch {
        // the process is leaving
      }
    }
  }

  /** The first reason decides the exit code; the stop itself runs once. */
  function end(reason: string, code: number, how: { flush?: boolean } = {}): void {
    if (ending) return;
    ending = true;
    exitCode = code;
    flushWanted = how.flush !== false;
    if (debug)
      say(`frapto: debug: stopping (${/^[a-z_]{1,32}$/.test(reason) ? reason : 'unknown'})`);
    // stop reading; what was read and not yet handled is dropped
    queue = [];
    head = 0;
    io.stdin.pause();
    if (parentTimer !== undefined) clock.clearTimeout(parentTimer);
    parentTimer = undefined;
    deadlineTimer = clock.setTimeout(() => {
      deadlineTimer = undefined;
      try {
        killAll();
      } finally {
        // something is still going on (a turn that does not end, a dispose that hangs): the process leaves
        io.proc.exit(exitCode);
        finish(exitCode, true);
      }
    }, SHUTDOWN_DEADLINE_MS);
    void stop(reason);
  }

  async function stop(reason: string): Promise<void> {
    try {
      // (1)-(4): requests are refused from here on, turns aborted, questions answered "no", sessions closed
      await server.shutdown(reason);
    } catch {
      // a session that cannot be closed cleanly is not a reason to stay
    }
    try {
      killShells(); // every session has been closed: whatever is left of the process's shell groups goes
    } catch {
      // as above
    }
    if (finished) return;
    // let the answer to a `shutdown` request reach the writer before its queue is judged
    await new Promise<void>((r) => setImmediate(r));
    // (5) what the client has not been sent yet
    if (!finished && flushWanted && !flushed()) {
      await new Promise<void>((resolve) => {
        const timer = clock.setTimeout(resolve, FLUSH_DEADLINE_MS);
        flushWaiter = () => {
          clock.clearTimeout(timer);
          resolve();
        };
      });
      flushWaiter = undefined;
    }
    if (finished) return;
    // a client that did not take what was written is not waited for any longer
    const abandoned = !flushed();
    peer.close(reason);
    writer.close();
    // (6)
    finish(exitCode, abandoned);
  }

  return done;
}
