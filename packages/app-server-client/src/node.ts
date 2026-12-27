// SPDX-License-Identifier: Apache-2.0
// The Node-only entry: start `frapto app-server` as a child process and speak over its standard input and output.
//   - no shell (`shell: false`): the command is a file to run and the arguments are passed as they are;
//   - the environment is exactly what the caller names (nothing is inherited), so the relay token can be given to the
//     child through `env` and never through `args` (a command line is visible to every process of the machine);
//   - standard error is the server's diagnostics: an async iterable of text, bounded (a reader that is slow or absent
//     loses the oldest text, never stalls the child or grows without bound). It is the server's text: the client never
//     puts it in an error, and a host that shows it shows it as text.
// The Tauri sidecar of Frapto Desktop is the same `Transport` written in Rust (UNVERIFIED here).
import { CHILD_MARK_VAR, isChildMark, newChildMark } from '@frapto/agent-core/shell/marker';
import { MAX_TIMER_MS } from '@frapto/app-server-protocol';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Transport, TransportCloseInfo } from './transport';

// What a host does after it SIGKILLed a server: end what the server left behind (see agent-core `shell/marker.ts`).
export { sweepOrphans } from '@frapto/agent-core/shell/marker';
export type { SweepOptions, SweepResult } from '@frapto/agent-core/shell/marker';

export interface SpawnAppServerOptions {
  command: string;
  args?: string[];
  /** The whole environment of the child (nothing else is inherited). */
  env: Record<string, string>;
  cwd?: string;
  /**
   * NODE_OPTIONS, NODE_PATH, LD_* and DYLD_* are not passed to the child (they run foreign code inside it, and the CLI
   * documents a clean NODE_OPTIONS as a requirement). True passes the environment exactly as given.
   */
  allowUnsafeEnv?: boolean;
  /**
   * The mark put in the child's environment as `FRAPTO_CHILD_MARK` (the server hands it to the shell commands it
   * starts, so that `sweepOrphans(mark)` can end them after a SIGKILL). Default: a fresh random one. A value that is
   * not 16-64 hex digits is replaced by a fresh one; a `FRAPTO_CHILD_MARK` in `env` is dropped. Not a secret.
   */
  childMark?: string;
  /** The timers of the close escalation; tests pass a clock that moves by hand. Default: the real one (unref'd). */
  clock?: {
    setTimeout(cb: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

export interface AppServerProcess {
  transport: Transport;
  stderr: AsyncIterable<string>;
  /** Ends the child at once (default SIGTERM: the server shuts its sessions down; SIGKILL leaves its shell children). */
  kill(signal?: 'SIGTERM' | 'SIGKILL'): void;
  /** The child's pid; undefined when it could not be started or has exited. */
  readonly pid: number | undefined;
  /** The mark the child (and what it starts) carries: give it to `sweepOrphans` after a SIGKILL of the child. */
  readonly childMark: string;
  /**
   * Closes the child's standard input and waits for it to exit. A child still running after `timeoutMs` (default
   * 5 000; above the timer ceiling it is the ceiling; NaN or below 0 is a RangeError) gets SIGTERM, and SIGKILL 2 000 ms after that. Resolves once it is gone (at once if it already is)
   * with how it ended and whether the timeout had to be used. Uses the process's clock, so a test can drive it.
   */
  closeAndWait(timeoutMs?: number): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
  }>;
}

/** The most stderr text kept for a reader that has not come yet, in characters. */
const MAX_STDERR_CHARS = 1_048_576;
/** A stderr line longer than this is cut (the rest of it is dropped). */
const MAX_STDERR_LINE = 4096;
/** After `close()`: how long the server has to leave by itself, then (after SIGTERM) to obey SIGTERM. */
const CLOSE_GRACE_MS = 5_000;
/** After the child exited: how long the streams have to end (a grandchild may hold them open). */
const STREAM_GRACE_MS = 250;
/** After `closeAndWait`'s SIGTERM: how long before SIGKILL. */
const WAIT_KILL_GRACE_MS = 2_000;
const DEFAULT_WAIT_MS = 5_000;
const UNSAFE_ENV = /^(?:NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*)$/;

const REAL_CLOCK = {
  setTimeout(cb: () => void, ms: number): unknown {
    const h = setTimeout(cb, ms);
    h.unref();
    return h;
  },
  clearTimeout(h: unknown): void {
    clearTimeout(h as NodeJS.Timeout);
  },
};

/**
 * Text of the server's stderr made safe to show: escape sequences (CSI, OSC, C1, single ESC) and control characters are
 * removed (a newline stays, a tab becomes a space), bidi controls and zero-width characters too.
 */
export function sanitizeStderr(line: string): string {
  return (
    line
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b[\s\S]?/g, '')
      .replace(/\t/g, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
  );
}

function safeEnv(o: SpawnAppServerOptions, mark: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env)) {
    if (k === CHILD_MARK_VAR) continue; // the mark is the one this function sets
    if (o.allowUnsafeEnv !== true && UNSAFE_ENV.test(k)) continue;
    env[k] = v;
  }
  env[CHILD_MARK_VAR] = mark;
  return env;
}

export function spawnAppServer(o: SpawnAppServerOptions): AppServerProcess {
  const childMark = isChildMark(o.childMark) ? o.childMark : newChildMark();
  let child: ChildProcess | undefined;
  let spawnFailed = false;
  try {
    child = spawn(o.command, o.args ?? [], {
      shell: false,
      env: safeEnv(o, childMark),
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    spawnFailed = true;
  }

  let onData: ((c: Uint8Array) => void) | undefined;
  let onClose: ((i: TransportCloseInfo) => void) | undefined;
  let drain: (() => void)[] = [];
  const early: Uint8Array[] = [];
  let closeInfo: TransportCloseInfo | undefined;
  let closeDelivered = false;
  let dead = spawnFailed;
  const clock = o.clock ?? REAL_CLOCK;
  let exited = false;
  let exitInfo: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
  const exitWaiters: (() => void)[] = [];
  let escalation: unknown;
  let streamGrace: unknown;

  const deliverClose = (): void => {
    if (closeInfo === undefined || closeDelivered || onClose === undefined) return;
    closeDelivered = true;
    const cb = onClose;
    const info = closeInfo;
    try {
      cb(info);
    } catch {
      // a callback of the host that throws must not break the transport
    }
  };
  const finish = (info: TransportCloseInfo): void => {
    if (closeInfo !== undefined) return;
    closeInfo = info;
    dead = true;
    deliverClose();
  };

  // ---- stderr: a bounded queue behind an async iterator ----
  let errChunks: string[] = [];
  let errChars = 0;
  let errEnded = false;
  let errWaiter: ((r: IteratorResult<string>) => void) | undefined;
  let partial = '';
  let skipping = false;
  /** Raw decoded text in; whole sanitised lines out (a line is cut at MAX_STDERR_LINE). */
  const errText = (raw: string): void => {
    let text = raw;
    for (;;) {
      const nl = text.indexOf('\n');
      if (nl < 0) break;
      const head = text.slice(0, nl);
      text = text.slice(nl + 1);
      if (!skipping) errPush(sanitizeStderr(partial + head).slice(0, MAX_STDERR_LINE) + '\n');
      skipping = false;
      partial = '';
    }
    if (skipping) return;
    partial += text;
    if (partial.length > MAX_STDERR_LINE) {
      errPush(sanitizeStderr(partial).slice(0, MAX_STDERR_LINE) + '\n');
      partial = '';
      skipping = true;
    }
  };
  const errFlush = (): void => {
    if (!skipping && partial !== '') errPush(sanitizeStderr(partial).slice(0, MAX_STDERR_LINE));
    partial = '';
  };
  const errPush = (s: string): void => {
    if (errWaiter !== undefined) {
      const w = errWaiter;
      errWaiter = undefined;
      w({ value: s, done: false });
      return;
    }
    errChunks.push(s);
    errChars += s.length;
    while (errChars > MAX_STDERR_CHARS && errChunks.length > 1)
      errChars -= (errChunks.shift() as string).length;
    if (errChars > MAX_STDERR_CHARS) {
      errChunks = [(errChunks[0] as string).slice(-MAX_STDERR_CHARS)];
      errChars = errChunks[0]!.length;
    }
  };
  const errEnd = (): void => {
    errFlush();
    errEnded = true;
    if (errWaiter !== undefined) {
      const w = errWaiter;
      errWaiter = undefined;
      w({ value: undefined, done: true });
    }
  };
  const stderr: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (errChunks.length > 0) {
          const s = errChunks.shift() as string;
          errChars -= s.length;
          return Promise.resolve({ value: s, done: false });
        }
        if (errEnded) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          errWaiter = resolve;
        });
      },
    }),
  };

  if (
    child === undefined ||
    child.stdin === null ||
    child.stdout === null ||
    child.stderr === null
  ) {
    queueMicrotask(() => {
      finish({ reason: 'error' });
      errEnd();
    });
  } else {
    const c = child;
    const { stdin, stdout } = c as {
      stdin: NonNullable<ChildProcess['stdin']>;
      stdout: NonNullable<ChildProcess['stdout']>;
    };
    stdout.on('data', (buf: Buffer) => {
      const chunk = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (onData === undefined) early.push(chunk.slice());
      else
        try {
          onData(chunk);
        } catch {
          // as above
        }
    });
    const decoder = new TextDecoder('utf-8');
    c.stderr!.on('data', (buf: Buffer) => errText(decoder.decode(buf, { stream: true })));
    c.stderr!.on('end', errEnd);
    stdin.on('drain', () => {
      const waiting = drain;
      drain = [];
      for (const cb of waiting) {
        try {
          cb();
        } catch {
          // as above
        }
      }
    });
    // the server going away shows as EPIPE on stdin; the 'close' of the child says why it went
    stdin.on('error', () => undefined);
    stdout.on('error', () => undefined);
    c.stderr!.on('error', () => undefined);
    c.on('error', () => {
      // the process could not be started (no such file, not allowed) or could not be signalled
      if (c.pid === undefined) {
        finish({ reason: 'error' });
        errEnd();
      }
    });
    const done = (code: number | null): void => {
      exited = true;
      if (escalation !== undefined) clock.clearTimeout(escalation);
      escalation = undefined;
      if (streamGrace !== undefined) clock.clearTimeout(streamGrace);
      streamGrace = undefined;
      finish(typeof code === 'number' ? { reason: 'exit', code } : { reason: 'exit' });
      errEnd();
    };
    // 'close' comes when the child is gone AND its streams ended; a grandchild that inherited stdout delays it for as
    // long as it lives, so after 'exit' the streams get a short grace and the transport closes either way
    c.on('exit', (code, signal) => {
      exited = true;
      exitInfo = { exitCode: code, signal };
      for (const w of exitWaiters.splice(0)) w();
      if (escalation !== undefined) clock.clearTimeout(escalation);
      escalation = undefined;
      streamGrace = clock.setTimeout(() => done(code), STREAM_GRACE_MS);
    });
    c.on('close', done);
  }

  const transport: Transport = {
    write(chunk) {
      if (dead || child?.stdin == null || child.stdin.destroyed || !child.stdin.writable)
        return true;
      try {
        return child.stdin.write(chunk);
      } catch {
        return true;
      }
    },
    onData(cb) {
      onData = cb;
      while (early.length > 0) {
        const c = early.shift() as Uint8Array;
        try {
          cb(c);
        } catch {
          // as above
        }
      }
    },
    onClose(cb) {
      onClose = cb;
      deliverClose();
    },
    onDrain(cb) {
      drain.push(cb);
    },
    close() {
      try {
        child?.stdin?.end();
      } catch {
        // already closed
      }
      // end of input is the polite way out; a server that does not take it is asked (SIGTERM), then made (SIGKILL)
      if (child === undefined || exited || escalation !== undefined) return;
      escalation = clock.setTimeout(() => {
        escalation = undefined;
        if (exited) return;
        try {
          child?.kill('SIGTERM');
        } catch {
          // already gone
        }
        escalation = clock.setTimeout(() => {
          escalation = undefined;
          if (exited) return;
          try {
            child?.kill('SIGKILL');
          } catch {
            // already gone
          }
        }, CLOSE_GRACE_MS);
      }, CLOSE_GRACE_MS);
    },
  };

  return {
    transport,
    stderr,
    childMark,
    get pid(): number | undefined {
      return exited || spawnFailed ? undefined : child?.pid;
    },
    closeAndWait(timeoutMs = DEFAULT_WAIT_MS) {
      // a number that is not one, or below 0, is a mistake: it must not end a live child at once. Above the timer
      // ceiling (Infinity, 2 ** 31 ...) the wait is the ceiling (a timer longer than that fires after 1 ms).
      if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
        return Promise.reject(
          new RangeError('closeAndWait: timeoutMs must be a number of 0 or more'),
        );
      }
      const waitMs = Math.min(timeoutMs, MAX_TIMER_MS);
      const outcome = (timedOut: boolean) => ({
        exitCode: exitInfo?.exitCode ?? null,
        signal: exitInfo?.signal ?? null,
        timedOut,
      });
      if (exited || child === undefined || child.pid === undefined) {
        return Promise.resolve(outcome(false));
      }
      const c = child;
      return new Promise((resolve) => {
        let timedOut = false;
        let timer: unknown;
        exitWaiters.push(() => {
          if (timer !== undefined) clock.clearTimeout(timer);
          resolve(outcome(timedOut));
        });
        try {
          c.stdin?.end();
        } catch {
          // already closed
        }
        timer = clock.setTimeout(() => {
          if (exited) return;
          timedOut = true;
          try {
            c.kill('SIGTERM');
          } catch {
            // already gone
          }
          timer = clock.setTimeout(() => {
            if (exited) return;
            try {
              c.kill('SIGKILL');
            } catch {
              // already gone
            }
          }, WAIT_KILL_GRACE_MS);
        }, waitMs);
      });
    },
    kill(signal = 'SIGTERM') {
      try {
        child?.kill(signal);
      } catch {
        // already gone
      }
    },
  };
}
