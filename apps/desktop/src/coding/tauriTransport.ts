// SPDX-License-Identifier: Apache-2.0
//
// The `Transport` of @frapto/app-server-client over Tauri: `appserver_start` with a Channel for what the child
// writes, `appserver_write` for what the client sends, `appserver_stop` at the end. Rust (commands/appserver_cmd.rs)
// cuts stdout into lines and checks every line written back; this file does not rely on that and checks again.
//
// Channel events (Rust -> page), each an object with a `kind`:
//   { kind: 'line', text }                 one line of the child's stdout, without its newline
//   { kind: 'invalid', reason }            a line Rust skipped (`utf8` | `too_large`); never any text
//   { kind: 'stderr', bytes }              how many bytes the child wrote to stderr; never any text
//   { kind: 'close', reason, code? }       `exited` (code) | `signal` | `stopped`
//
// Least trust. The child's lines are data from a process that works on untrusted folders and model output, and the
// events are rebuilt field by field (own data properties only). A line is delivered only when it is text that is
// well formed, has no NUL, no BOM, no CR/LF inside and is at most MAX_LINE_BYTES_OUT bytes; a line that is not is
// dropped and counted (its text is never kept or passed on, so no error can echo it), and the client sees a gap
// in `seq` where it matters. Fifty rejected lines in a row end the connection (the same rule as the protocol's
// MAX_CONSECUTIVE_PROTOCOL_ERRORS). An event that is not one of the four kinds is ignored. Whether a line is a
// JSON-RPC message of the protocol is the client's job (schema validation; unknown methods are ignored there).
//
// Order. Lines are delivered synchronously in the order the Channel gives them (Tauri's Channel orders by index).
// Writes go one at a time: the shell runs each `appserver_write` on its own thread, so two in flight could be
// written in either order. The queue is bounded by `writeHighWaterBytes`; past it `write` says `false` until the
// queue is empty (`onDrain`).
//
// Ending. `close` (from the client), a `close` event, a failed or refused write and too many rejected lines end the
// transport once; `onClose` runs once, after the last delivered line. After the end nothing is delivered and writes
// are dropped. What was written but not answered is UNKNOWN (the client rejects it as `closed`); nothing here
// retries. A write the shell refuses or fails drops the rest of the queue: the next line would be a reply to a
// request whose predecessor is missing.
//
// No token and no path pass through this file: the page sends the client's own frames (the shell refuses anything
// else), and the child gets no credential from the page.
import type { Transport, TransportCloseInfo } from '@frapto/app-server-client';
import {
  MAX_CONSECUTIVE_PROTOCOL_ERRORS,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
} from '@frapto/app-server-protocol';
import { ownValue } from '../chat/safeRead';
import type { Invoke } from '../store/tauriStore';
import { toWellFormed } from '../store/validate';
import { CodingError, startErrorCode, writeErrorCode, type CodingErrorCode } from './errors';

/** What `Channel` of `@tauri-apps/api/core` offers. */
export interface ChannelLike {
  onmessage: (message: unknown) => void;
}

export interface TauriTransportDeps {
  invoke: Invoke;
  Channel: new () => ChannelLike;
}

export interface TauriTransportOptions {
  /** Bytes that may wait for the shell before `write` says "full". Default 1 MiB. */
  writeHighWaterBytes?: number;
}

export interface TransportStats {
  /** Bytes the child wrote to its standard error (only the number; the text never reaches the page). */
  stderrBytes: number;
  stderrEvents: number;
  /** Lines (and Rust's `invalid` reports) that were not delivered. */
  rejectedLines: number;
  /** Events of a kind this file does not know (ignored). */
  unknownEvents: number;
  /** The fixed code of the last write that failed. */
  lastError?: CodingErrorCode;
}

export interface TauriTransport extends Transport {
  stats(): TransportStats;
}

const DEFAULT_WRITE_HIGH_WATER = 1_048_576;
/** What may wait for a reader that is not registered yet (the client registers in the same tick). */
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_IN_LINE = /[\u0000\n\r]/;
const BOM = '\uFEFF';

const encoder = new TextEncoder();
/** `fatal`: invalid UTF-8 is an error, never U+FFFD; `ignoreBOM`: a BOM stays in the text, where it is refused. */
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array || Object.prototype.toString.call(v) === '[object Uint8Array]';
}

/** A `{ kind, text }` line of the child as the bytes to hand to the client, or undefined when it is not fit. */
function acceptLine(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string') return undefined;
  // a character is at least one byte, so this is a cheap way to refuse a huge string without encoding it
  if (text.length > MAX_LINE_BYTES_OUT) return undefined;
  if (FORBIDDEN_IN_LINE.test(text) || text.startsWith(BOM)) return undefined;
  if (toWellFormed(text) !== text) return undefined;
  const body = encoder.encode(text);
  if (body.length > MAX_LINE_BYTES_OUT) return undefined;
  const out = new Uint8Array(body.length + 1);
  out.set(body);
  out[body.length] = 0x0a;
  return out;
}

/** One frame from the client as the text of its line: exactly `<one JSON text>\n`. */
function acceptFrame(chunk: unknown): string | undefined {
  if (!isBytes(chunk)) return undefined;
  const n = chunk.length;
  if (n < 2 || n - 1 > MAX_LINE_BYTES_IN || chunk[n - 1] !== 0x0a) return undefined;
  let text: string;
  try {
    text = strictDecoder.decode(chunk.subarray(0, n - 1));
  } catch {
    return undefined;
  }
  if (FORBIDDEN_IN_LINE.test(text) || text.startsWith(BOM)) return undefined;
  return text;
}

class Tauri implements TauriTransport {
  readonly #invoke: Invoke;
  readonly #highWater: number;

  #onData: ((chunk: Uint8Array) => void) | undefined;
  #onClose: ((info: TransportCloseInfo) => void) | undefined;
  #drain: (() => void)[] = [];

  /** Lines that came before (or while) the reader was being attached, in order. */
  #pending: Uint8Array[] = [];
  #pendingBytes = 0;
  #pumpScheduled = false;

  #ended = false;
  #closeInfo: TransportCloseInfo | undefined;
  #closeDelivered = false;
  #stopCalled = false;

  #rejectedRun = 0;
  readonly #stats: TransportStats = {
    stderrBytes: 0,
    stderrEvents: 0,
    rejectedLines: 0,
    unknownEvents: 0,
  };

  #queue: { line: string; bytes: number }[] = [];
  #queuedBytes = 0;
  #writing = false;
  #full = false;

  constructor(invoke: Invoke, highWater: number) {
    this.#invoke = invoke;
    this.#highWater = highWater;
  }

  stats(): TransportStats {
    return { ...this.#stats };
  }

  // ---- child -> page ----

  /** The Channel's handler. Never throws: whatever arrives, the stream goes on or ends. */
  handle = (message: unknown): void => {
    if (this.#ended) return;
    try {
      this.#dispatch(message);
    } catch {
      this.#reject();
    }
  };

  #dispatch(message: unknown): void {
    const kind = ownValue(message, 'kind');
    if (kind === 'line') {
      const text = ownValue(message, 'text');
      if (text === '') return; // an empty line is not a frame (the client skips it too)
      const bytes = acceptLine(text);
      if (bytes === undefined) return this.#reject();
      this.#rejectedRun = 0;
      this.#deliver(bytes);
    } else if (kind === 'invalid') {
      this.#reject();
    } else if (kind === 'stderr') {
      const n = ownValue(message, 'bytes');
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
        this.#stats.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, this.#stats.stderrBytes + n);
        this.#stats.stderrEvents++;
      } else {
        this.#stats.unknownEvents++;
      }
    } else if (kind === 'close') {
      this.#endWith(closeInfo(message), false);
    } else {
      this.#stats.unknownEvents++;
    }
  }

  #reject(): void {
    this.#stats.rejectedLines++;
    this.#rejectedRun++;
    if (this.#rejectedRun >= MAX_CONSECUTIVE_PROTOCOL_ERRORS)
      this.#endWith({ reason: 'error' }, true);
  }

  #deliver(bytes: Uint8Array): void {
    const reader = this.#onData;
    if (reader !== undefined && this.#pending.length === 0 && !this.#pumpScheduled) {
      try {
        reader(bytes);
      } catch {
        // a reader that throws must not break the stream
      }
      return;
    }
    this.#pending.push(bytes);
    this.#pendingBytes += bytes.length;
    if (this.#pendingBytes > MAX_PENDING_BYTES) {
      this.#pending = [];
      this.#pendingBytes = 0;
      this.#endWith({ reason: 'error' }, true);
      return;
    }
    this.#schedulePump();
  }

  #schedulePump(): void {
    if (this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    queueMicrotask(() => {
      this.#pumpScheduled = false;
      this.#pump();
    });
  }

  /** What was kept for the reader, then the end (only after the last line). */
  #pump(): void {
    const reader = this.#onData;
    if (reader !== undefined) {
      const lines = this.#pending;
      this.#pending = [];
      this.#pendingBytes = 0;
      for (const bytes of lines) {
        try {
          reader(bytes);
        } catch {
          // as above
        }
      }
    }
    const cb = this.#onClose;
    if (
      cb !== undefined &&
      this.#closeInfo !== undefined &&
      !this.#closeDelivered &&
      this.#pending.length === 0
    ) {
      this.#closeDelivered = true;
      try {
        cb(this.#closeInfo);
      } catch {
        // as above
      }
    }
  }

  // ---- page -> child ----

  write(chunk: Uint8Array): boolean {
    if (this.#ended) return true; // after the end: dropped, like a write to a closed pipe
    const line = acceptFrame(chunk);
    if (line === undefined) {
      // Not one frame of the client's writer: a bug or a hostile caller. Nothing is sent; the stream ends
      // (returning false without ever draining would leave every request waiting for its timeout).
      this.#stats.lastError = 'refused';
      this.#endWith({ reason: 'error' }, true);
      return false;
    }
    const bytes = chunk.length;
    this.#queue.push({ line, bytes });
    this.#queuedBytes += bytes;
    this.#pumpWrites();
    if (this.#queuedBytes >= this.#highWater) {
      this.#full = true;
      return false;
    }
    return true;
  }

  #pumpWrites(): void {
    if (this.#writing || this.#queue.length === 0 || this.#ended) return;
    const item = this.#queue.shift() as { line: string; bytes: number };
    this.#writing = true;
    this.#send(item.line).then(
      () => {
        this.#writing = false;
        this.#queuedBytes -= item.bytes;
        if (this.#ended) return;
        if (this.#queue.length > 0) return this.#pumpWrites();
        if (this.#full) {
          this.#full = false;
          const waiting = this.#drain;
          this.#drain = [];
          for (const cb of waiting) {
            try {
              cb();
            } catch {
              // as above
            }
          }
        }
      },
      (e: unknown) => {
        this.#writing = false;
        this.#stats.lastError = writeErrorCode(e); // the code only; the rejection is dropped here
        this.#endWith({ reason: 'error' }, true);
      },
    );
  }

  async #send(line: string): Promise<void> {
    await this.#invoke('appserver_write', { line });
  }

  // ---- registration and end ----

  onData(cb: (chunk: Uint8Array) => void): void {
    this.#onData = cb;
    if (this.#pending.length > 0) this.#schedulePump();
  }

  onClose(cb: (info: TransportCloseInfo) => void): void {
    this.#onClose = cb;
    if (this.#closeInfo !== undefined) this.#schedulePump();
  }

  onDrain(cb: () => void): void {
    this.#drain.push(cb);
  }

  close(): void {
    this.#endWith({ reason: 'eof' }, true);
  }

  /** Ends the transport once. `stop` asks the shell to stop the child (once over the whole life of the transport). */
  #endWith(info: TransportCloseInfo, stop: boolean): void {
    if (stop) this.#stop();
    if (this.#ended) return;
    this.#ended = true;
    this.#closeInfo = info;
    this.#queue = [];
    this.#queuedBytes = 0;
    this.#schedulePump();
  }

  #stop(): void {
    if (this.#stopCalled) return;
    this.#stopCalled = true;
    // the answer (how the child ended) is not needed here, and a failure is not actionable: swallowed, never shown
    void (async () => {
      try {
        await this.#invoke('appserver_stop', {});
      } catch {
        // nothing of it is kept
      }
    })();
  }

  /** The start failed: whatever the Channel still delivers is ignored. */
  detach(): void {
    this.#ended = true;
  }
}

function closeInfo(message: unknown): TransportCloseInfo {
  const reason = ownValue(message, 'reason');
  if (reason === 'stopped') return { reason: 'eof' };
  if (reason === 'exited' || reason === 'signal') {
    const code = ownValue(message, 'code');
    if (reason === 'exited' && typeof code === 'number' && Number.isSafeInteger(code)) {
      return { reason: 'exit', code };
    }
    return { reason: 'exit' };
  }
  return { reason: 'error' };
}

/**
 * Starts the child through the shell and returns the Transport over it. Rejects with a CodingError (a fixed code)
 * when it cannot be started. Nothing of the shell's rejection is kept.
 */
export async function createTauriTransport(
  deps: TauriTransportDeps,
  opts: TauriTransportOptions = {},
): Promise<TauriTransport> {
  const highWater = opts.writeHighWaterBytes ?? DEFAULT_WRITE_HIGH_WATER;
  if (!Number.isSafeInteger(highWater) || highWater < 1) {
    throw new RangeError('writeHighWaterBytes must be a positive integer');
  }
  const transport = new Tauri(deps.invoke, highWater);
  const channel = new deps.Channel();
  channel.onmessage = transport.handle;
  try {
    await deps.invoke('appserver_start', { onEvent: channel });
  } catch (e) {
    transport.detach();
    throw new CodingError(startErrorCode(e));
  }
  return transport;
}
