// SPDX-License-Identifier: Apache-2.0
//
// Timing checks in unit tests ("this is not quadratic", "this does not backtrack"). They guard against work that
// grows without bound, which is slow EVERY time; one slow run on a machine busy with other test files (a
// descheduled process, a garbage collection, four busy loops) says nothing about the code. So: the fastest of a
// few runs, against a bound far above what a healthy run needs and far below what a runaway one takes.

/** The slowest a run of hostile text may take, in the fastest of its runs. */
export const HOSTILE_INPUT_MS = 500;

/** The fastest of `runs` runs of `f` (after one warm-up), in milliseconds. */
export function bestOf(f: () => unknown, runs = 5): number {
  f();
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t = process.hrtime.bigint();
    f();
    best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
  }
  return best;
}
