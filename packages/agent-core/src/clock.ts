// SPDX-License-Identifier: Apache-2.0
//
// Time as a dependency. Code that waits (a reconnect backoff, a server's start-up deadline, a job poll) takes a
// `Clock`, so its tests move time by hand (`fakeClock` in clock.testkit.ts) instead of sleeping.

import { MAX_TIMER_MS } from '@frapto/relay-client';

export interface TimerHandle {
  /** Stops the timer; harmless when it has fired or was stopped already. */
  cancel(): void;
}

export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
  /**
   * Milliseconds on a clock that only moves forward (a change of the wall clock does not move it). For measuring how long
   * ago something was. Absent: `now` is all there is.
   */
  monotonic?(): number;
  /** Calls `fn` once after `ms`. The real clock's timer never keeps the process alive (it is unref'd). */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /** Resolves after `ms`; rejects with an `AbortError` as soon as `signal` aborts (at once when it already has). */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

function abortError(): Error {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

/** The real clock. A delay above the longest `setTimeout` holds is clamped (a bare one would fire after 1 ms). */
export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS));
    t.unref();
    return { cancel: () => clearTimeout(t) };
  },
  sleep(ms, signal) {
    if (signal?.aborted === true) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        h.cancel();
        reject(abortError());
      };
      const h = systemClock.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
};
