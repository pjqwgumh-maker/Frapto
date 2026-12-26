// SPDX-License-Identifier: Apache-2.0
// Test helpers shared by the peer's tests: a clock that moves only when told, and promise utilities. Not exported
// from the package; only *.test.ts files import it.
import type { PeerClock } from './jsonrpc';

/** A clock that only moves when told: no test depends on the wall clock. */
export class FakeClock implements PeerClock {
  now = 0;
  #next = 1;
  readonly #timers = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.now + ms, cb });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number);
  }
  get timers(): number {
    return this.#timers.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let best: [number, { at: number; cb: () => void }] | undefined;
      for (const e of this.#timers) {
        if (e[1].at <= target && (best === undefined || e[1].at < best[1].at)) best = e;
      }
      if (best === undefined) break;
      this.#timers.delete(best[0]);
      this.now = best[1].at;
      best[1].cb();
    }
    this.now = target;
  }
}

/** Lets every already-resolved promise chain run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

export function deferred<T = unknown>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** Settles into a plain description, so a test can look at a rejection without leaving it unhandled. */
export function outcome<T>(p: Promise<T>): {
  state: 'pending' | 'ok' | 'err';
  value?: unknown;
  count: number;
} {
  const o: { state: 'pending' | 'ok' | 'err'; value?: unknown; count: number } = {
    state: 'pending',
    count: 0,
  };
  p.then(
    (v) => {
      o.state = 'ok';
      o.value = v;
      o.count++;
    },
    (e: unknown) => {
      o.state = 'err';
      o.value = e;
      o.count++;
    },
  );
  return o;
}
