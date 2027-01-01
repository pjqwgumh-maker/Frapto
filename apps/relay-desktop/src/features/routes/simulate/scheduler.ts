// SPDX-License-Identifier: Apache-2.0

/**
 * Something that runs a function later. It is given in (never reached for as a global) so a test can
 * move time by hand instead of waiting for it.
 */
export interface Scheduler {
  /** Runs `fn` once after `ms`. The returned function cancels it; calling it again is harmless. */
  after(ms: number, fn: () => void): () => void;
}

/** How long one attempt stays lit in the replay. */
export const REPLAY_STEP_MS = 380;

/** The real one: `setTimeout`. */
export function createTimeoutScheduler(): Scheduler {
  return {
    after(ms, fn) {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  };
}
