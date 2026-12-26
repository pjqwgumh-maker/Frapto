// SPDX-License-Identifier: Apache-2.0
// An in-memory pipe: the two ends of one connection, for tests and for a server that runs in the same process. Bytes
// are copied and delivered in a microtask (like a real pipe, a write never calls the reader's callback inside the call),
// in order; a full buffer says `false` and drains; closing one end is end of input for the other.
import type { Transport, TransportCloseInfo } from './transport';

export interface MemoryTransportOptions {
  /** Bytes that may wait unread before `write` says "full". Default 1 MiB. */
  highWaterBytes?: number;
}

const DEFAULT_HIGH_WATER = 1_048_576;

class Endpoint implements Transport {
  peer!: Endpoint;
  readonly #highWater: number;
  /** Bytes this end wrote that the other end has not taken yet. */
  #queue: Uint8Array[] = [];
  /** The first chunk of `#queue` not delivered yet (a head index: taking from the front of an array is O(n)). */
  #head = 0;
  #queued = 0;
  #scheduled = false;
  #full = false;
  #onData: ((chunk: Uint8Array) => void) | undefined;
  #onClose: ((info: TransportCloseInfo) => void) | undefined;
  #drain: (() => void)[] = [];
  #closing = false;
  #closeInfo: TransportCloseInfo | undefined;
  #closeDelivered = false;

  constructor(highWater: number) {
    this.#highWater = highWater;
  }

  write(chunk: Uint8Array): boolean {
    if (this.#closing || this.peer.#closing) return true; // after the end: dropped, like a write to a closed pipe
    if (!(chunk instanceof Uint8Array)) return true;
    const copy = chunk.slice();
    this.#queue.push(copy);
    this.#queued += copy.length;
    this.#schedule();
    if (this.#queued >= this.#highWater) {
      this.#full = true;
      return false;
    }
    return true;
  }

  onData(cb: (chunk: Uint8Array) => void): void {
    this.#onData = cb;
    // data that came before the reader was there is delivered now (to this end: what the PEER wrote)
    this.peer.#schedule();
  }

  onClose(cb: (info: TransportCloseInfo) => void): void {
    this.#onClose = cb;
    this.#deliverClose();
  }

  onDrain(cb: () => void): void {
    this.#drain.push(cb);
  }

  close(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#pump();
    });
  }

  /** Delivers what this end wrote to the other end, then (when this end closed) the close of both. */
  #pump(): void {
    const reader = this.peer.#onData;
    if (reader !== undefined) {
      while (this.#head < this.#queue.length) {
        const chunk = this.#queue[this.#head++] as Uint8Array;
        this.#queued -= chunk.length;
        try {
          reader(chunk);
        } catch {
          // a reader that throws must not break the pipe
        }
      }
    }
    if (this.#head >= this.#queue.length && reader !== undefined) {
      this.#queue = [];
      this.#head = 0;
    }
    const empty = this.#head >= this.#queue.length;
    if (empty && this.#full) {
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
    if (this.#closing && empty) {
      this.peer.#end({ reason: 'eof' });
      this.#end({ reason: 'eof' });
    }
  }

  #end(info: TransportCloseInfo): void {
    if (this.#closeInfo !== undefined) return;
    this.#closeInfo = info;
    this.#closing = true;
    this.#deliverClose();
  }

  #deliverClose(): void {
    if (this.#closeInfo === undefined || this.#closeDelivered || this.#onClose === undefined)
      return;
    this.#closeDelivered = true;
    const cb = this.#onClose;
    const info = this.#closeInfo;
    queueMicrotask(() => {
      try {
        cb(info);
      } catch {
        // as above
      }
    });
  }
}

/** The two ends of one pipe: what one writes, the other reads. */
export function createMemoryTransportPair(o: MemoryTransportOptions = {}): [Transport, Transport] {
  const high = o.highWaterBytes ?? DEFAULT_HIGH_WATER;
  if (!Number.isSafeInteger(high) || high < 1)
    throw new RangeError('highWaterBytes must be a positive integer');
  const a = new Endpoint(high);
  const b = new Endpoint(high);
  a.peer = b;
  b.peer = a;
  return [a, b];
}
