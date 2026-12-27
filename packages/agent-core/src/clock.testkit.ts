// SPDX-License-Identifier: Apache-2.0
//
// A clock that only moves when a test says so. Not part of the package's public entry (index.ts does not export it).

import type { Clock, TimerHandle } from './clock.js';

interface Timer {
  due: number;
  seq: number;
  fn: () => void;
  live: boolean;
}

/** A fake clock starting at `start` (epoch ms). `advance` runs due timers in time order, then lets promises settle. */
export function fakeClock(start = 0): Clock & { advance(ms: number): Promise<void> } {
  let now = start;
  let seq = 0;
  const timers: Timer[] = [];
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const clock: Clock & { advance(ms: number): Promise<void> } = {
    now: () => now,
    setTimeout(fn, ms): TimerHandle {
      const t: Timer = { due: now + Math.max(0, ms), seq: seq++, fn, live: true };
      timers.push(t);
      return {
        cancel: () => {
          t.live = false;
          const i = timers.indexOf(t);
          if (i >= 0) timers.splice(i, 1);
        },
      };
    },
    sleep(ms, signal) {
      const abort = (): Error =>
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      if (signal?.aborted === true) return Promise.reject(abort());
      return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          h.cancel();
          reject(abort());
        };
        const h = clock.setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    async advance(ms) {
      const target = now + Math.max(0, ms);
      for (;;) {
        let next: Timer | undefined;
        for (const t of timers) {
          if (
            t.due <= target &&
            (next === undefined || t.due < next.due || (t.due === next.due && t.seq < next.seq))
          ) {
            next = t;
          }
        }
        if (next === undefined) break;
        timers.splice(timers.indexOf(next), 1);
        now = Math.max(now, next.due);
        next.fn();
        await settle();
      }
      now = target;
      await settle();
    },
  };
  return clock;
}
