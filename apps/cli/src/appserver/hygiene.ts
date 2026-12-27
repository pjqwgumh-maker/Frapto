// SPDX-License-Identifier: Apache-2.0
//
// Standard output of `frapto app-server` carries NDJSON frames and nothing else: one stray byte (a library that
// prints, a warning, a console.log left in a dependency) makes the client's framing fail. So the very first thing the
// process does, before any other module of the program is evaluated (see bin.ts: this file is the only static import
// there, and it imports nothing), is to take the real write of standard output, hand it to the frame writer as a
// byte sink and point everything else at standard error:
//   - process.stdout.write (also for a library that binds it later: it is replaced on the stream itself)
//   - console.log / info / debug / warn / error / trace / dir
//   - Node's warnings (the default printer is replaced by one redacted line)
// A library that took `process.stdout.write.bind(...)` BEFORE this runs would still hold the real write, which is why
// the order matters and a test pins it. This file has no dependencies and only erasable TypeScript, so that it can
// also be run by Node directly (the tests do).
import type { ByteSink } from '@frapto/app-server-protocol';

export interface StreamLike {
  writableLength?: number;
  destroy?: () => unknown;
  write(chunk: unknown, a?: unknown, b?: unknown): boolean;
  once(event: string, fn: (...args: unknown[]) => void): unknown;
  on(event: string, fn: (...args: unknown[]) => void): unknown;
  off(event: string, fn: (...args: unknown[]) => void): unknown;
}

export interface ProcLike {
  stdout: StreamLike;
  stderr: StreamLike;
  env: Record<string, string | undefined>;
  on(event: string, fn: (...args: unknown[]) => void): unknown;
  listeners(event: string): ((...args: unknown[]) => void)[];
  removeListener(event: string, fn: (...args: unknown[]) => void): unknown;
}

export interface StdoutGuard {
  /** The only way to the real standard output: whole frames, as bytes. */
  frameSink: ByteSink;
  /** What the stream says went wrong (EPIPE, a closed pipe). One that came before the listener is delivered at once. */
  onError(fn: (e: unknown) => void): void;
  /** Once the program knows its secrets (the relay token), what is said on stderr passes them. */
  setRedact(fn: (text: string) => string): void;
  /** Does standard output still hold bytes the reader has not taken? (process.stdout cannot be destroyed.) */
  pending(): boolean;
  /** Puts the stream, console and warnings back as they were (tests; the process normally exits instead). */
  restore(): void;
}

const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir'] as const;
const GUARDED = Symbol.for('frapto.stdoutGuard');
/** The same value as MAX_WARNING_CHARS of the protocol; this file runs before any other module is loaded (bundle.test.ts), so it cannot import it. `hygiene.test.ts` reads this line and compares the number with the protocol's, and cuts a long warning, so a drift fails there. */
const MAX_WARNING_CHARS = 500;

/** Escapes and other control characters are not shown (a terminal would act on them); newline and tab stay. */
const CONTROL = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]|\u001b/g;

function describe(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return typeof v.stack === 'string' ? v.stack : `${v.name}: ${v.message}`;
  try {
    const j = JSON.stringify(v);
    return j === undefined ? String(v) : j;
  } catch {
    return '[unprintable]';
  }
}

export function guardStdout(
  proc: ProcLike,
  opts: { console?: Record<string, unknown> } = {},
): StdoutGuard {
  const stdout = proc.stdout as StreamLike & { [GUARDED]?: true };
  if (stdout[GUARDED] === true) throw new Error('standard output is already guarded');
  const con = opts.console ?? (globalThis.console as unknown as Record<string, unknown>);

  // ---- the real write, taken first
  const realWrite = stdout.write;
  const write = (chunk: Uint8Array): boolean => realWrite.call(stdout, chunk) as boolean;
  const stderrWrite = proc.stderr.write.bind(proc.stderr) as (s: string) => unknown;

  // ---- what is said on stderr: redacted, without control characters
  const envToken = (proc.env['FRAPTO_RELAY_TOKEN'] ?? '').trim();
  let redact = (text: string): string => {
    let out = text;
    if (envToken.length >= 4) out = out.split(envToken).join('[redacted]');
    return out.replace(/\bfrl_[0-9A-Za-z_-]{8,}/g, '[redacted]');
  };
  const say = (text: string): void => {
    try {
      let out: string;
      try {
        out = redact(text);
      } catch {
        out = '[unprintable]';
      }
      stderrWrite(out.replace(CONTROL, ''));
    } catch {
      // standard error is not ours to repair
    }
  };

  // ---- standard output errors: handed on, never an unhandled 'error' event
  const listeners: ((e: unknown) => void)[] = [];
  let early: { e: unknown }[] = [];
  const onStdoutError = (...args: unknown[]): void => {
    const e = args[0];
    if (listeners.length === 0) {
      if (early.length < 4) early.push({ e });
      return;
    }
    for (const fn of listeners) {
      try {
        fn(e);
      } catch {
        // a listener that fails must not break the stream's emit
      }
    }
  };
  stdout.on('error', onStdoutError);

  // ---- everything else that would write to standard output goes to standard error
  const redirected = (chunk: unknown, a?: unknown, b?: unknown): boolean => {
    if (chunk instanceof Uint8Array) {
      say(new TextDecoder().decode(chunk));
    } else {
      say(describe(chunk));
    }
    const cb = typeof a === 'function' ? a : b;
    if (typeof cb === 'function') {
      try {
        (cb as () => void)();
      } catch {
        // as above
      }
    }
    return true;
  };
  (stdout as { write: unknown }).write = redirected;
  stdout[GUARDED] = true;

  const originals = new Map<string, unknown>();
  for (const m of CONSOLE_METHODS) {
    if (typeof con[m] !== 'function') continue;
    originals.set(m, con[m]);
    con[m] = (...args: unknown[]): void => say(`${args.map(describe).join(' ')}\n`);
  }

  // ---- warnings: Node's own printer is replaced by one line
  const nodeWarningListeners = proc.listeners('warning');
  for (const fn of nodeWarningListeners) proc.removeListener('warning', fn);
  const onWarning = (...args: unknown[]): void => {
    const w = args[0] as { name?: unknown; message?: unknown } | null;
    let name = 'Warning';
    let message = '';
    try {
      if (typeof w?.name === 'string') name = w.name;
      message = describe(w?.message ?? '');
    } catch {
      message = '[unprintable]';
    }
    const one = `${name}: ${message}`.replace(/\s*[\r\n]+\s*/g, ' ').trim();
    say(`frapto: warning: ${one.slice(0, MAX_WARNING_CHARS)}\n`);
  };
  proc.on('warning', onWarning);

  let restored = false;
  return {
    frameSink: {
      write: write,
      onDrain: (cb) => {
        stdout.once('drain', () => cb());
      },
    },
    onError(fn) {
      listeners.push(fn);
      const waiting = early;
      early = [];
      for (const { e } of waiting) {
        try {
          fn(e);
        } catch {
          // as above
        }
      }
    },
    setRedact(fn) {
      redact = fn;
    },
    pending() {
      return typeof stdout.writableLength === 'number' && stdout.writableLength > 0;
    },
    restore() {
      if (restored) return;
      restored = true;
      (stdout as { write: unknown }).write = realWrite;
      delete stdout[GUARDED];
      stdout.off('error', onStdoutError);
      for (const [m, fn] of originals) con[m] = fn;
      proc.removeListener('warning', onWarning);
      for (const fn of nodeWarningListeners) proc.on('warning', fn);
    },
  };
}
