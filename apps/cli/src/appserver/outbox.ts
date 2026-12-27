// SPDX-License-Identifier: Apache-2.0
//
// The outbox: the one queue between the sessions of the app-server and its peer.
//
//  - it NUMBERS the notifications: `seq` of a session starts at 1 and rises by exactly one for every notification
//    that is sent (a joined `message.delta` counts once), so a client can see that nothing was lost or repeated
//  - it hands them to the peer in order while the peer can take them (`writable`); while it cannot, they wait here
//  - while they wait, consecutive `message.delta` pieces of one session and turn are JOINED into one notification (up
//    to `maxDeltaBytes` of text). Nothing else is ever joined, reordered or dropped: a tool call, an approval or the
//    end of a turn is not something a slow client may miss
//  - it is BOUNDED: when what waits would pass `maxQueueBytes`, the client has stopped reading; `onOverflow` runs
//    once (the server ends every turn and the process exits with code 5) and nothing is queued or sent afterwards
//
// Whoever wires the peer gives `writable` (for example "the frame writer holds less than a few kilobytes") and calls
// `flush()` when the sink drains; without `writable` the peer is always taken to be able to write and the frame
// writer's own bound (`MAX_QUEUE_BYTES`, which ends the connection too) is the only buffer.
import { MAX_DELTA_CHUNK_BYTES, type NotificationName } from '@frapto/app-server-protocol';

export interface OutboxPeer {
  notify(method: string, params: unknown): void;
}

export interface OutboxOptions {
  peer: OutboxPeer;
  /** What may wait here, in bytes (an estimate of the encoded size). */
  maxQueueBytes: number;
  /** The most bytes of text one `message.delta` carries (UTF-8). */
  maxDeltaBytes: number;
  /** The bound was passed. Called once. */
  onOverflow: () => void;
  /** Can the peer take one more notification now? Default: always. */
  writable?: () => boolean;
  /** A problem with a notification (it is then counted, reported to `onInvalid` and not sent). */
  check?: (method: string, params: Record<string, unknown>) => string | undefined;
  /** Is a `message.delta` checked too? Default yes; the server leaves the hot path alone unless it is developing. */
  checkDeltas?: boolean;
  /** A notification was refused (by `check`, or because it cannot be encoded): its method, which is a fixed word. */
  onInvalid?: (method: string) => void;
}

export interface OutboxStats {
  queuedBytes: number;
  queuedItems: number;
  sent: number;
  /** Pieces that were joined into one that waited. */
  coalesced: number;
  /** Notifications the `check` refused. */
  invalid: number;
  /** Notifications the `check` was asked about. */
  checked: number;
  overflowed: boolean;
}

interface Item {
  sessionId: string;
  method: string;
  params: Record<string, unknown>;
  seq: number;
  bytes: number;
  /** For a message.delta: the turn and the number of bytes of its text. */
  delta?: { turn: unknown; textBytes: number };
}

/** Per-notification cost on top of its text (the keys, the envelope). */
const OVERHEAD = 96;
/** Closed sessions remembered (ids are never reused; the memory is bounded). */
const CLOSED_MEMORY = 4096;

/** The longest prefix of `text` that is at most `maxBytes` of UTF-8 and does not split a character. */
function takePrefix(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Notifications added after v1.0: they do not count in the `seq` of the session (see the protocol spec). */
const UNNUMBERED: ReadonlySet<string> = new Set(['mcp.status']);

export class Outbox {
  readonly #peer: OutboxPeer;
  readonly #maxQueue: number;
  readonly #maxDelta: number;
  readonly #onOverflow: () => void;
  readonly #writable: () => boolean;
  readonly #check: OutboxOptions['check'];
  readonly #checkDeltas: boolean;
  readonly #onInvalid: OutboxOptions['onInvalid'];
  #queue: (Item | undefined)[] = [];
  #head = 0;
  #queued = 0;
  #pushed = 0;
  #sentItems = 0;
  #sent = 0;
  #coalesced = 0;
  #invalid = 0;
  #checked = 0;
  #dead = false;
  #overflowed = false;
  #flushing = false;
  readonly #seq = new Map<string, number>();
  /** The last queued item of each session (a delta may be joined into it). */
  readonly #tail = new Map<string, Item>();
  readonly #closed = new Set<string>();
  #waiters: { target: number; resolve: () => void }[] = [];

  constructor(o: OutboxOptions) {
    if (!Number.isSafeInteger(o.maxQueueBytes) || o.maxQueueBytes < 1) {
      throw new RangeError('maxQueueBytes');
    }
    if (
      !Number.isSafeInteger(o.maxDeltaBytes) ||
      o.maxDeltaBytes < 4 ||
      o.maxDeltaBytes > MAX_DELTA_CHUNK_BYTES
    ) {
      throw new RangeError('maxDeltaBytes');
    }
    this.#peer = o.peer;
    this.#maxQueue = o.maxQueueBytes;
    this.#maxDelta = o.maxDeltaBytes;
    this.#onOverflow = o.onOverflow;
    this.#writable = o.writable ?? ((): boolean => true);
    this.#check = o.check;
    this.#checkDeltas = o.checkDeltas ?? true;
    this.#onInvalid = o.onInvalid;
  }

  get stats(): OutboxStats {
    return {
      queuedBytes: this.#queued,
      queuedItems: this.#queue.length - this.#head,
      sent: this.#sent,
      coalesced: this.#coalesced,
      invalid: this.#invalid,
      checked: this.#checked,
      overflowed: this.#overflowed,
    };
  }

  /**
   * Queues one notification of a session; `sessionId` and `seq` are set here, whatever `params` holds. A
   * notification of a session that was closed, or after the outbox was cut off, is ignored.
   */
  push(sessionId: string, method: NotificationName, params: object): void {
    if (this.#dead || this.#closed.has(sessionId)) return;
    const rest = params as Record<string, unknown>;
    if (method === 'message.delta' && typeof rest['text'] === 'string') {
      this.#pushDelta(sessionId, rest, rest['text']);
    } else {
      let bytes: number;
      try {
        bytes = Buffer.byteLength(JSON.stringify(rest)) + OVERHEAD;
      } catch {
        this.#refused(method);
        return;
      }
      this.#enqueue({ sessionId, method, params: rest, seq: 0, bytes });
    }
    this.flush();
  }

  #pushDelta(sessionId: string, rest: Record<string, unknown>, text: string): void {
    let remaining = text;
    while (remaining !== '' && !this.#dead) {
      const tail = this.#tail.get(sessionId);
      const room =
        tail?.delta !== undefined && tail.delta.turn === rest['turn']
          ? this.#maxDelta - tail.delta.textBytes
          : 0;
      if (tail?.delta !== undefined && room > 0) {
        const piece = takePrefix(remaining, room);
        if (piece !== '') {
          const added = Buffer.byteLength(piece);
          if (this.#queued + added > this.#maxQueue) return this.#overflow();
          tail.params['text'] = (tail.params['text'] as string) + piece;
          tail.delta.textBytes += added;
          tail.bytes += added;
          this.#queued += added;
          this.#coalesced++;
          remaining = remaining.slice(piece.length);
          continue;
        }
      }
      const piece = takePrefix(remaining, this.#maxDelta);
      remaining = remaining.slice(piece.length);
      const textBytes = Buffer.byteLength(piece);
      this.#enqueue({
        sessionId,
        method: 'message.delta',
        params: { ...rest, text: piece },
        seq: 0,
        bytes: textBytes + OVERHEAD,
        delta: { turn: rest['turn'], textBytes },
      });
    }
  }

  #enqueue(item: Item): void {
    if (this.#queued + item.bytes > this.#maxQueue) return this.#overflow();
    item.params = { ...item.params, sessionId: item.sessionId, seq: 0 };
    if (this.#check !== undefined && (this.#checkDeltas || item.method !== 'message.delta')) {
      // checked as it will be sent (a refused one takes no seq, so the numbers have no gap)
      const probe = { ...item.params, seq: 1 };
      this.#checked++;
      let problem: string | undefined;
      try {
        problem = this.#check(item.method, probe);
      } catch {
        problem = 'check_failed';
      }
      if (problem !== undefined) {
        this.#refused(item.method);
        return;
      }
    }
    if (UNNUMBERED.has(item.method)) {
      // takes no number of the stream: a client that does not know the name drops it and would see a gap. It carries
      // the last number used (1 when none yet), which a client that knows the name does not check
      item.seq = Math.max(1, this.#seq.get(item.sessionId) ?? 0);
    } else {
      item.seq = (this.#seq.get(item.sessionId) ?? 0) + 1;
      this.#seq.set(item.sessionId, item.seq);
    }
    item.params['seq'] = item.seq;
    this.#queue.push(item);
    this.#queued += item.bytes;
    this.#pushed++;
    this.#tail.set(item.sessionId, item);
  }

  #refused(method: string): void {
    this.#invalid++;
    try {
      this.#onInvalid?.(method);
    } catch {
      // what the owner does with it is not our business
    }
  }

  #overflow(): void {
    if (this.#overflowed) return;
    this.#overflowed = true;
    this.dispose();
    try {
      this.#onOverflow();
    } catch {
      // the bound is passed whatever the callback does
    }
  }

  /** Hands what waits to the peer, in order, while it can take it. */
  flush(): void {
    if (this.#dead || this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#head < this.#queue.length && !this.#dead && this.#writable()) {
        const item = this.#queue[this.#head] as Item;
        this.#queue[this.#head++] = undefined;
        this.#queued -= item.bytes;
        if (this.#tail.get(item.sessionId) === item) this.#tail.delete(item.sessionId);
        this.#sentItems++;
        this.#sent++;
        try {
          this.#peer.notify(item.method, item.params);
        } catch {
          // a peer never throws from notify; if it does, the notification is lost like any other write
        }
      }
      if (this.#head >= this.#queue.length) {
        this.#queue = [];
        this.#head = 0;
      } else if (this.#head >= 1024 && this.#head * 2 >= this.#queue.length) {
        this.#queue = this.#queue.slice(this.#head);
        this.#head = 0;
      }
      this.#release();
    } finally {
      this.#flushing = false;
    }
  }

  #release(): void {
    if (this.#waiters.length === 0) return;
    const keep: { target: number; resolve: () => void }[] = [];
    for (const w of this.#waiters) {
      if (this.#dead || this.#sentItems >= w.target) w.resolve();
      else keep.push(w);
    }
    this.#waiters = keep;
  }

  /** Resolves when everything pushed before this call has been handed to the peer (or the outbox was cut off). */
  drained(): Promise<void> {
    if (this.#dead || this.#sentItems >= this.#pushed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#waiters.push({ target: this.#pushed, resolve });
    });
  }

  /**
   * A session id that was closed is used again (close, then resume of the same id): it is heard again, its `seq`
   * starting at 1. Opening a session that was not closed changes nothing.
   */
  openSession(sessionId: string): void {
    this.#closed.delete(sessionId);
  }

  /** Nothing of this session is queued or sent from now on (what it already queued is still sent, in order). */
  closeSession(sessionId: string): void {
    this.#closed.delete(sessionId);
    this.#closed.add(sessionId);
    while (this.#closed.size > CLOSED_MEMORY) {
      this.#closed.delete(this.#closed.values().next().value as string);
    }
    this.#tail.delete(sessionId);
    this.#seq.delete(sessionId);
  }

  /** Drops what waits and refuses more. */
  dispose(): void {
    this.#dead = true;
    this.#queue = [];
    this.#head = 0;
    this.#queued = 0;
    this.#tail.clear();
    this.#release();
  }
}
