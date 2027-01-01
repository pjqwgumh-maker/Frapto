// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { outcomeOf, type RequestOutcome } from './logFilters';

type RequestLog = Schemas['RequestLog'];

/** Height of one tick of the tape, px: two of ink, one of air. */
export const SCRUB_TICK_PX = 3;

const RANK: Record<RequestOutcome, number> = { ok: 0, fallback: 1, failed: 2 };
const KINDS: RequestOutcome[] = ['ok', 'fallback', 'failed'];

const whole = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0);

/** How many buckets fit in `bandPx` of tape: one per tick, and never more than there are rows. */
export function bucketCountFor(bandPx: number, rows: number): number {
  if (!Number.isFinite(bandPx) || bandPx <= 0) return 0;
  return Math.min(whole(rows), Math.floor(bandPx / SCRUB_TICK_PX));
}

/**
 * The tape: `rows` (newest first) folded into at most `buckets` buckets, each as bad as the
 * worst request it holds (failed over fallback over ok), so one failure among thousands is
 * still a mark. One pass over the rows. `thumb` is where the rows on screen
 * ([windowStart, windowEnd)) fall, in bucket units (0 .. buckets.length).
 */
export function scrubberModel(
  rows: RequestLog[],
  p: { buckets: number; windowStart: number; windowEnd: number },
): { buckets: RequestOutcome[]; thumb: { from: number; to: number } } {
  const n = rows.length;
  const b = Math.min(whole(p.buckets), n);
  if (n === 0 || b === 0) return { buckets: [], thumb: { from: 0, to: 0 } };

  const worst = new Array<number>(b).fill(0);
  for (let i = 0; i < n; i++) {
    const at = Math.min(b - 1, Math.floor((i * b) / n)); // which bucket row i falls in
    const rank = RANK[outcomeOf(rows[i] as RequestLog)];
    if (rank > (worst[at] as number)) worst[at] = rank;
  }

  const at = (row: number): number => (Number.isNaN(row) ? 0 : Math.min(Math.max(row, 0), n));
  const start = at(p.windowStart);
  const end = Math.max(start, at(p.windowEnd));
  return {
    buckets: worst.map((w) => KINDS[w] as RequestOutcome),
    thumb: { from: (start * b) / n, to: (end * b) / n },
  };
}

/**
 * The first row of a window of `visible` rows that is centred on the row a pointer is over
 * (`fraction` of the way down the tape), kept inside the list.
 */
export function rowFromFraction(fraction: number, count: number, visible: number): number {
  const n = whole(count);
  const f = Number.isFinite(fraction) ? Math.min(Math.max(fraction, 0), 1) : 0;
  const last = Math.max(0, n - Math.max(0, Math.round(visible)));
  return Math.min(Math.max(Math.round(f * n - visible / 2), 0), last);
}

/** The first row of the last screenful: the furthest a window of `pageRows` rows goes. */
export function lastFirstRow(count: number, pageRows: number): number {
  return Math.max(0, whole(count) - whole(pageRows));
}

/**
 * Where a key press puts the first row on screen. It stays inside the list, and a key never
 * moves the wrong way: past the last screenful (the page has a footer under the list) a
 * "down" stays where it is, it does not jump back up to the last screenful.
 */
export function stepRow(first: number, delta: number, count: number, pageRows: number): number {
  if (whole(count) === 0) return 0;
  const from = whole(first);
  const to = from + (Number.isFinite(delta) ? Math.trunc(delta) : 0);
  if (to >= from) return Math.max(from, Math.min(to, lastFirstRow(count, pageRows)));
  return Math.min(from, Math.max(to, 0));
}
