// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  bucketCountFor,
  lastFirstRow,
  rowFromFraction,
  scrubberModel,
  SCRUB_TICK_PX,
  stepRow,
} from './scrubberModel';
import { log } from './testkit';

const mk = (kinds: ('ok' | 'fallback' | 'failed')[]) =>
  kinds.map((k, i) =>
    log(`r${i}`, {
      status: k === 'failed' ? 503 : 200,
      attempts: Array.from({ length: k === 'fallback' ? 2 : 1 }, (_, j) => ({
        seq: j + 1,
        target: 't/m',
        key_name: 'k',
        duration_ms: 1,
      })),
    }),
  );
const win = (windowStart: number, windowEnd: number, buckets = 10) => ({
  buckets,
  windowStart,
  windowEnd,
});

describe('scrubberModel', () => {
  it('has nothing to show for no rows', () => {
    expect(scrubberModel([], win(0, 0))).toEqual({ buckets: [], thumb: { from: 0, to: 0 } });
  });

  it('with fewer rows than buckets, every row has its own bucket', () => {
    const m = scrubberModel(mk(['ok', 'failed', 'fallback']), win(0, 3, 10));
    expect(m.buckets).toEqual(['ok', 'failed', 'fallback']);
    expect(m.thumb).toEqual({ from: 0, to: 3 });
  });

  it('takes the worst outcome of the rows a bucket covers: failed over fallback over ok', () => {
    const rows = mk(['ok', 'ok', 'fallback', 'ok', 'ok', 'failed', 'fallback', 'ok']);
    // 4 buckets of 2 rows each
    const m = scrubberModel(rows, win(0, 2, 4));
    expect(m.buckets).toEqual(['ok', 'fallback', 'failed', 'fallback']);
  });

  it('a lone failed row among thousands still shows', () => {
    const rows = mk(Array.from({ length: 2000 }, () => 'ok'));
    rows[1234] = mk(['failed'])[0]!;
    const m = scrubberModel(rows, win(0, 20, 100));
    expect(m.buckets).toHaveLength(100);
    expect(m.buckets.filter((b) => b === 'failed')).toHaveLength(1);
    expect(m.buckets[Math.floor((1234 / 2000) * 100)]).toBe('failed');
  });

  it('each row falls in exactly one bucket, in order (no row is skipped when they do not divide)', () => {
    const rows = mk(['failed', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'failed', 'ok']); // 11 rows
    const m = scrubberModel(rows, win(0, 1, 4));
    expect(m.buckets).toHaveLength(4);
    expect(m.buckets[0]).toBe('failed'); // the first row
    expect(m.buckets[3]).toBe('failed'); // the tenth row is in the last bucket
  });

  it('the thumb is in bucket units and follows the window', () => {
    const rows = mk(Array.from({ length: 100 }, () => 'ok'));
    const m = scrubberModel(rows, win(25, 50, 10));
    expect(m.thumb).toEqual({ from: 2.5, to: 5 });
  });

  it('the thumb stays inside the band at both ends', () => {
    const rows = mk(Array.from({ length: 50 }, () => 'ok'));
    expect(scrubberModel(rows, win(-5, 10, 10)).thumb.from).toBe(0);
    expect(scrubberModel(rows, win(45, 999, 10)).thumb.to).toBe(10);
    expect(scrubberModel(rows, win(60, 90, 10)).thumb).toEqual({ from: 10, to: 10 });
  });

  it('a window that ends before it starts is empty, not negative', () => {
    const rows = mk(Array.from({ length: 50 }, () => 'ok'));
    const t = scrubberModel(rows, win(30, 10, 10)).thumb;
    expect(t.to).toBeGreaterThanOrEqual(t.from);
  });

  it('is not fooled by NaN, Infinity or fractions', () => {
    const rows = mk(['ok', 'failed', 'ok', 'ok']);
    const m = scrubberModel(rows, { buckets: Number.NaN, windowStart: Number.NaN, windowEnd: 2 });
    expect(m.buckets.length).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(m.thumb.from) && Number.isFinite(m.thumb.to)).toBe(true);
    const m2 = scrubberModel(rows, { buckets: 2.9, windowStart: 0, windowEnd: Infinity });
    expect(m2.buckets).toHaveLength(2);
    expect(m2.thumb.to).toBe(2);
  });

  it('a huge list stays one pass and a bounded number of buckets', () => {
    const n = 1_000_000;
    const rows = Array.from({ length: n }, (_, i) =>
      log(`r${i}`, { status: i % 1000 === 0 ? 500 : 200 }),
    );
    const m = scrubberModel(rows, win(0, 30, 250));
    expect(m.buckets).toHaveLength(250);
    expect(m.buckets.every((b) => b === 'failed')).toBe(true); // 4000 rows per bucket, each holds one
  });
});

describe('bucketCountFor', () => {
  it('one bucket per tick of height, never more than the rows, none for nothing', () => {
    expect(bucketCountFor(300, 5000)).toBe(Math.floor(300 / SCRUB_TICK_PX));
    expect(bucketCountFor(300, 7)).toBe(7);
    expect(bucketCountFor(300, 0)).toBe(0);
    // a tick is 3px high, and a part of a tick does not count
    expect(SCRUB_TICK_PX).toBe(3);
    expect(bucketCountFor(301, 5000)).toBe(100);
    expect(bucketCountFor(302, 5000)).toBe(100);
    expect(bucketCountFor(0, 100)).toBe(0);
    expect(bucketCountFor(Number.NaN, 100)).toBe(0);
  });
});

describe('rowFromFraction', () => {
  it('puts the row under the pointer in the middle of the window', () => {
    // 1000 rows, 20 visible: the pointer at 50% is row 500, so the window starts at 490
    expect(rowFromFraction(0.5, 1000, 20)).toBe(490);
  });
  it('never goes outside the list', () => {
    expect(rowFromFraction(0, 1000, 20)).toBe(0);
    expect(rowFromFraction(1, 1000, 20)).toBe(980);
    expect(rowFromFraction(-3, 1000, 20)).toBe(0);
    expect(rowFromFraction(9, 1000, 20)).toBe(980);
    expect(rowFromFraction(Number.NaN, 1000, 20)).toBe(0);
  });
  it('a list shorter than the screen always starts at the top', () => {
    expect(rowFromFraction(0.9, 10, 20)).toBe(0);
  });
});

describe('stepRow and lastFirstRow', () => {
  it('moves by delta inside the list', () => {
    expect(stepRow(10, 1, 100, 14)).toBe(11);
    expect(stepRow(10, -1, 100, 14)).toBe(9);
    expect(stepRow(10, 13, 100, 14)).toBe(23);
    expect(stepRow(10, -13, 100, 14)).toBe(0);
  });
  it('stops where the last screenful starts, and at the first row', () => {
    expect(stepRow(85, 5, 100, 14)).toBe(86);
    expect(stepRow(86, 1, 100, 14)).toBe(86);
    expect(stepRow(0, -1, 100, 14)).toBe(0);
    // no step stays where it is, even past the last screenful
    expect(stepRow(95, 0, 100, 14)).toBe(95);
    expect(stepRow(10, 0, 100, 14)).toBe(10);
    expect(stepRow(0, 0, 100, 14)).toBe(0);
    expect(lastFirstRow(100, 14)).toBe(86);
    expect(lastFirstRow(5, 14)).toBe(0);
  });
  it('never moves the wrong way: past the last screenful (the page has a footer), down stays down', () => {
    expect(stepRow(95, 1, 100, 14)).toBe(95);
    expect(stepRow(95, 13, 100, 14)).toBe(95);
    expect(stepRow(95, -1, 100, 14)).toBe(94);
  });
  it('is not fooled by NaN or an empty list', () => {
    expect(stepRow(Number.NaN, 1, 100, 14)).toBe(1);
    expect(stepRow(3, 1, 0, 14)).toBe(0);
    expect(lastFirstRow(Number.NaN, 14)).toBe(0);
  });
});

describe('scrubberModel with a window that is not a number', () => {
  it('puts the thumb at the top, not at NaN', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, status: 200, attempts: [] }));
    const m = scrubberModel(rows as never, {
      buckets: 5,
      windowStart: Number.NaN,
      windowEnd: Number.NaN,
    });
    expect(m.thumb).toEqual({ from: 0, to: 0 });
  });
});
