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
/** A replay never takes longer than this, however many steps the relay lists (100 would be ~38 s). */
export const REPLAY_MAX_MS = 6000;

/** The time each of `n` steps stays lit: `REPLAY_STEP_MS`, or less when that would pass the cap. */
export function stepMsFor(n: number): number {
  return Math.max(1, Math.min(REPLAY_STEP_MS, Math.floor(REPLAY_MAX_MS / Math.max(1, n))));
}

/** The real one: `setTimeout`. */
export function createTimeoutScheduler(): Scheduler {
  return {
    after(ms, fn) {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  };
}
