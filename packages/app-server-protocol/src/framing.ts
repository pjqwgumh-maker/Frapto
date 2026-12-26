// SPDX-License-Identifier: Apache-2.0
// NDJSON framing for the app-server stdio transport: one JSON object per line, UTF-8, LF terminated (CRLF accepted).
//
// This layer reads UNTRUSTED bytes from a peer process and writes the bytes the peer reads. It uses only `Uint8Array`
// and `TextDecoder` / `TextEncoder` (no `Buffer`, no Node module), because it runs in the browser (Frapto Desktop) too.
//
// LineSplitter (bytes in, lines out)
//   - Chunks may end anywhere, mid-character included: the bytes of a line are kept as bytes (never decoded piece by
//     piece), and the whole line is decoded once, strictly, when its newline arrives. So the lines do not depend on
//     how the stream was cut. Splitting only ever happens at byte 0x0A: U+2028 / U+2029 / U+0085 / lone CR are data.
//   - A line over `maxLineBytes` is never buffered: the splitter keeps at most `maxLineBytes + 1` bytes of a line (the
//     +1 is a CR that may belong to a CRLF), reports ONE `too_long` the moment the line is known to be too long, and
//     throws the rest away up to the next newline. Memory is constant, whatever the peer sends. Resync is at the next
//     newline: a frame never contains a raw newline, so the bytes after one start a new frame. (The consecutive-error
//     count of the RPC layer is what ends a connection that keeps sending garbage; this layer never gives up.)
//   - A line is rejected, not repaired: invalid UTF-8 is `invalid_utf8` (no U+FFFD substitution), a NUL byte is `nul`,
//     a leading BOM is `bom`, more than `maxDepth` open `[` / `{` (counted by a byte scan that knows strings and
//     escapes, before anything parses the text) is `too_deep`. When more than one applies the first of that order is
//     reported, so the answer does not depend on the order the checks run in.
//   - An empty line is skipped. A final line with no newline is judged by `end()`: complete -> a line; cut short (an
//     open string or bracket) -> `truncated`; a JSON object cannot become valid by being cut, so returning a complete
//     unterminated line is safe, and a truncated one is never handed on.
//   - A rejection carries a reason and a byte count, never the input.
//   - Events from one `push` are at most as large as the chunk (no line is held back and then released in a burst, no
//     queue is kept): the caller's backpressure (stop reading when work is in flight) is what bounds the rate.
//
// parseFrameText (one line -> a value)
//   - JSON.parse, but a failure is only `{ ok: false, kind: 'syntax', offset? }`: the engine's message quotes the input,
//     so it is never passed on. What it returns is NOT trusted: it must go through `validate` (schema.ts), which copies
//     it safely. Three things JSON.parse does that the schema layer is there for: a key `__proto__` is an own data
//     property (it moves no prototype, but `Object.assign` / a setter would be the hazard), `1e999` is Infinity and
//     `9007199254740993` is already rounded. Duplicate keys: the last one wins (JSON.parse). That is accepted on
//     purpose: both ends parse with JSON.parse, the validated copy is the value that is used, and a duplicate key cannot
//     be injected through text (strings are escaped); a fail-closed check would need a full tokenizer for nothing.
//
// FrameWriter (messages in, bytes out)
//   - One frame = ONE `sink.write` of `JSON + "\n"`, nothing else is ever written. The JSON is a single object (anything
//     else is refused), has no raw CR/LF (JSON.stringify escapes them), and U+0085 / U+2028 / U+2029, which
//     JSON.stringify leaves raw, are written as escapes so no line-oriented reader can split inside a frame. Lone
//     surrogates are escaped by JSON.stringify, so the bytes are always valid UTF-8.
//   - A frame over `maxLineBytes` is not sent (`too_large`: the caller sends a smaller one). A value that cannot be
//     serialised (BigInt, a cycle, a throwing toJSON or getter, undefined ...) is `unserializable`; send never throws.
//   - Back-pressure: while the sink says "full" frames queue, in order, up to `maxQueueBytes`; the frame that would pass
//     the bound is NOT queued: `onOverflow` runs once and every later send is `overflow`. `droppable` frames may use at
//     most half the bound and are `dropped` beyond that, so noise can never cause an overflow or starve the frames that
//     must arrive. A sink that throws ends the writer (`onError` once, then `closed`). `close()` drops what is queued.

export type RejectReason = 'too_long' | 'invalid_utf8' | 'nul' | 'bom' | 'too_deep' | 'truncated';

export type LineEvent =
  | { kind: 'line'; text: string }
  | {
      kind: 'rejected';
      reason: RejectReason;
      /** The line's length in bytes (for `too_long`: always maxLineBytes + 1, the rest is not counted). */
      bytes: number;
    };

const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_ARRAY = 0x5b;
const OPEN_OBJECT = 0x7b;
const CLOSE_ARRAY = 0x5d;
const CLOSE_OBJECT = 0x7d;

function requirePositiveInteger(name: string, v: number): void {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`${name} must be a positive integer`);
}

function asBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError('a chunk must be a Uint8Array');
}

/** One pass over the bytes of a line: more than `maxDepth` containers open at once, and whether it ends inside one. */
function scanStructure(b: Uint8Array, maxDepth: number): { tooDeep: boolean; open: boolean } {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < b.length; i++) {
    const c = b[i] as number;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BACKSLASH) escaped = true;
      else if (c === QUOTE) inString = false;
    } else if (c === QUOTE) inString = true;
    else if (c === OPEN_ARRAY || c === OPEN_OBJECT) {
      if (++depth > maxDepth) return { tooDeep: true, open: true };
    } else if ((c === CLOSE_ARRAY || c === CLOSE_OBJECT) && depth > 0) depth--;
  }
  return { tooDeep: false, open: inString || depth > 0 };
}

export class LineSplitter {
  readonly #maxLineBytes: number;
  readonly #maxDepth: number;
  readonly #decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  /** The bytes of the line being read, when it is not wholly inside the current chunk. Never above maxLineBytes + 1. */
  #buf: Uint8Array = new Uint8Array(0);
  #len = 0;
  /** Inside a line that was reported too long: everything up to the next newline is dropped. */
  #skipping = false;

  constructor(o: { maxLineBytes: number; maxDepth: number }) {
    requirePositiveInteger('maxLineBytes', o.maxLineBytes);
    requirePositiveInteger('maxDepth', o.maxDepth);
    this.#maxLineBytes = o.maxLineBytes;
    this.#maxDepth = o.maxDepth;
  }

  /** Bytes of an unfinished line held right now (for tests and monitoring; at most maxLineBytes + 1). */
  get bufferedBytes(): number {
    return this.#len;
  }

  /** Size of the internal buffer (at most maxLineBytes + 2, whatever the peer sends). */
  get bufferCapacity(): number {
    return this.#buf.length;
  }

  push(chunk: Uint8Array): LineEvent[] {
    const view = asBytes(chunk);
    const out: LineEvent[] = [];
    const max = this.#maxLineBytes;
    let pos = 0;
    while (pos < view.length) {
      const nl = view.indexOf(LF, pos);
      if (this.#skipping) {
        if (nl < 0) break; // the rest of the chunk belongs to the dropped line
        this.#skipping = false;
        pos = nl + 1;
        continue;
      }
      const end = nl < 0 ? view.length : nl;
      const total = this.#len + (end - pos);
      if (nl >= 0) {
        // the line is complete
        if (this.#len === 0) {
          this.#finish(view.subarray(pos, end), out); // wholly inside this chunk: no copy
        } else if (total > max + 1) {
          this.#len = 0;
          out.push({ kind: 'rejected', reason: 'too_long', bytes: max + 1 });
        } else {
          this.#append(view, pos, end);
          const line = this.#buf.subarray(0, this.#len);
          this.#len = 0;
          this.#finish(line, out);
        }
        pos = nl + 1;
        continue;
      }
      // no newline in the rest of the chunk
      if (total >= max + 2) {
        // known to be too long (even a trailing CR could not bring it down to maxLineBytes): report it now, drop the rest
        this.#len = 0;
        this.#skipping = true;
        out.push({ kind: 'rejected', reason: 'too_long', bytes: max + 1 });
      } else {
        this.#append(view, pos, end);
      }
      break;
    }
    return out;
  }

  /** The stream ended. A final line without a newline is returned if it is complete and rejected if it is cut short. */
  end(): LineEvent[] {
    const out: LineEvent[] = [];
    if (this.#skipping) {
      this.#skipping = false; // its too_long was reported already
      return out;
    }
    if (this.#len > 0) {
      const line = this.#buf.subarray(0, this.#len);
      this.#len = 0;
      this.#finish(line, out, true);
    }
    return out;
  }

  #append(view: Uint8Array, from: number, to: number): void {
    const need = this.#len + (to - from);
    if (need > this.#buf.length) {
      // doubling, but never beyond what a line may hold
      const next = new Uint8Array(
        Math.min(this.#maxLineBytes + 2, Math.max(need, 256, this.#buf.length * 2)),
      );
      next.set(this.#buf.subarray(0, this.#len));
      this.#buf = next;
    }
    this.#buf.set(view.subarray(from, to), this.#len);
    this.#len = need;
  }

  /** `raw` is one line without its LF. It is judged here; nothing in `raw` is kept (the caller may reuse it). */
  #finish(raw: Uint8Array, out: LineEvent[], unterminated = false): void {
    const n = raw.length > 0 && raw[raw.length - 1] === CR ? raw.length - 1 : raw.length;
    if (n > this.#maxLineBytes) {
      out.push({ kind: 'rejected', reason: 'too_long', bytes: this.#maxLineBytes + 1 });
      return;
    }
    if (n === 0) return;
    const b = raw.subarray(0, n);
    const reject = (reason: RejectReason): void => {
      out.push({ kind: 'rejected', reason, bytes: n });
    };
    if (n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return reject('bom');
    if (b.indexOf(0) >= 0) return reject('nul');
    let text: string;
    try {
      text = this.#decoder.decode(b);
    } catch {
      return reject('invalid_utf8');
    }
    const shape = scanStructure(b, this.#maxDepth);
    if (shape.tooDeep) return reject('too_deep');
    if (unterminated && shape.open) return reject('truncated');
    out.push({ kind: 'line', text });
  }
}

// ---------- one line -> a value ----------

export type ParseResult =
  | { ok: true; value: unknown }
  | {
      ok: false;
      kind: 'syntax';
      /** Where the engine says it stopped, when it says (a character index into the text). */
      offset?: number;
    };

/** The engine's own position, which ends its message; text quoted earlier in the message cannot forge it. */
const POSITION_AT_END = /\bat position (\d+)(?: \(line \d+ column \d+\))?$/;

export function parseFrameText(text: string): ParseResult {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    const m = e instanceof Error ? POSITION_AT_END.exec(e.message) : null;
    const offset = m?.[1] === undefined ? NaN : Number(m[1]);
    // the message itself is dropped: V8 quotes the input in it
    return Number.isSafeInteger(offset) && offset <= text.length
      ? { ok: false, kind: 'syntax', offset }
      : { ok: false, kind: 'syntax' };
  }
}

// ---------- messages -> bytes ----------

export interface ByteSink {
  /** Takes the chunk (it may keep it). false = its buffer is full: stop writing until the drain callback runs. */
  write(chunk: Uint8Array): boolean;
  /** `cb` is called once, the next time the sink can take more. */
  onDrain(cb: () => void): void;
}

/**
 * written: handed to the sink. queued: waits for the sink. dropped: a `droppable` frame that was not kept.
 * too_large / unserializable: not sent, nothing changed. overflow: the queue bound was passed (the connection is to be
 * ended). closed: the writer is closed or its sink failed.
 */
export type SendResult =
  'written' | 'queued' | 'dropped' | 'too_large' | 'unserializable' | 'overflow' | 'closed';

/** What JSON.stringify leaves raw although a reader that splits lines on Unicode separators would break there. */
const RAW_SEPARATORS = /[\u0085\u2028\u2029]/g;
const encoder = new TextEncoder();

function encodeFrame(
  message: unknown,
  maxLineBytes: number,
): Uint8Array | 'too_large' | 'unserializable' {
  let json: unknown;
  try {
    json = JSON.stringify(message);
  } catch {
    return 'unserializable';
  }
  // an object only: a frame is never a bare string, number, array or null (JSON.stringify gives undefined for the rest)
  if (typeof json !== 'string' || json.charCodeAt(0) !== OPEN_OBJECT) return 'unserializable';
  // escaping only lengthens, and a UTF-8 byte is never fewer than a UTF-16 unit: too long as text is too long
  if (json.length > maxLineBytes) return 'too_large';
  const text = json.replace(
    RAW_SEPARATORS,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  const bytes = encoder.encode(`${text}\n`);
  return bytes.length - 1 > maxLineBytes ? 'too_large' : bytes;
}

export class FrameWriter {
  readonly #sink: ByteSink;
  readonly #maxLineBytes: number;
  readonly #maxQueueBytes: number;
  readonly #onOverflow: () => void;
  readonly #onError: (e: unknown) => void;
  #queue: (Uint8Array | undefined)[] = [];
  #head = 0;
  #queued = 0;
  /** The sink said "full" and has not drained yet. */
  #waiting = false;
  #flushing = false;
  #again = false;
  /** Inside sink.write: a frame sent from there waits its turn (the sink never sees two writes at once). */
  #writing = false;
  #dead = false;
  #overflowed = false;

  constructor(o: {
    sink: ByteSink;
    maxLineBytes: number;
    maxQueueBytes: number;
    onOverflow: () => void;
    onError: (e: unknown) => void;
  }) {
    requirePositiveInteger('maxLineBytes', o.maxLineBytes);
    requirePositiveInteger('maxQueueBytes', o.maxQueueBytes);
    this.#sink = o.sink;
    this.#maxLineBytes = o.maxLineBytes;
    this.#maxQueueBytes = o.maxQueueBytes;
    this.#onOverflow = o.onOverflow;
    this.#onError = o.onError;
  }

  /** Bytes of frames the writer still references (for tests and monitoring): equals queuedBytes when nothing written is kept. */
  get retainedBytes(): number {
    let n = 0;
    for (const f of this.#queue) if (f !== undefined) n += f.length;
    return n;
  }

  /** Bytes waiting for the sink; never above maxQueueBytes. */
  get queuedBytes(): number {
    return this.#queued;
  }

  send(message: unknown, o?: { droppable?: boolean }): SendResult {
    if (this.#dead) return 'closed';
    if (this.#overflowed) return 'overflow';
    const frame = encodeFrame(message, this.#maxLineBytes);
    if (typeof frame === 'string') return frame;
    if (!this.#waiting && !this.#writing && this.#head === this.#queue.length) {
      if (!this.#write(frame)) return 'closed';
      // a sink that called back into send() while it was writing left frames behind it: they go next, in order
      if (!this.#waiting && this.#head < this.#queue.length) this.#flush();
      return 'written';
    }
    if (o?.droppable === true) {
      if (this.#queued + frame.length > this.#maxQueueBytes / 2) return 'dropped';
    } else if (this.#queued + frame.length > this.#maxQueueBytes) {
      this.#overflowed = true;
      try {
        this.#onOverflow();
      } catch {
        // the bound is passed whatever the callback does
      }
      return 'overflow';
    }
    this.#queue.push(frame);
    this.#queued += frame.length;
    return 'queued';
  }

  /** Stops writing; what is queued is dropped. Idempotent; does not call onError. */
  close(): void {
    this.#dead = true;
    this.#clear();
  }

  #clear(): void {
    this.#queue = [];
    this.#head = 0;
    this.#queued = 0;
  }

  #fail(e: unknown): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#clear();
    try {
      this.#onError(e);
    } catch {
      // a failing error handler must not turn a dead sink into an exception in the caller
    }
  }

  /** One write of one whole frame. false = the frame did not reach the sink (it threw; the writer is dead now). */
  #write(frame: Uint8Array): boolean {
    let room: boolean;
    this.#writing = true;
    try {
      room = this.#sink.write(frame);
    } catch (e) {
      this.#fail(e);
      return false;
    } finally {
      this.#writing = false;
    }
    if (!room) {
      this.#waiting = true;
      try {
        this.#sink.onDrain(this.#drained);
      } catch (e) {
        this.#fail(e);
      }
    }
    return true;
  }

  readonly #drained = (): void => {
    if (this.#dead || !this.#waiting) return; // closed, or a drain nobody waits for
    this.#waiting = false;
    this.#flush();
  };

  /** Writes the queue in order until it is empty or the sink is full again. Iterative: a sink that calls back at once cannot grow the stack. */
  #flush(): void {
    if (this.#flushing) {
      this.#again = true;
      return;
    }
    this.#flushing = true;
    try {
      do {
        this.#again = false;
        while (!this.#waiting && !this.#dead && this.#head < this.#queue.length) {
          const frame = this.#queue[this.#head] as Uint8Array;
          this.#queue[this.#head++] = undefined; // let go of it: a written frame must not stay referenced
          this.#queued -= frame.length;
          this.#write(frame);
        }
        if (this.#dead) break;
        if (this.#head === this.#queue.length) {
          this.#queue = [];
          this.#head = 0;
        } else if (this.#head >= 1024 && this.#head * 2 >= this.#queue.length) {
          this.#queue = this.#queue.slice(this.#head);
          this.#head = 0;
        }
      } while (this.#again);
    } finally {
      this.#flushing = false;
    }
  }
}
