// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_WINDOW_ROWS, readRowH, visibleRange, windowOf, type WindowInput } from './window';

const base: WindowInput = {
  count: 2000,
  rowH: 50,
  top: 0,
  viewH: 500,
  listTop: 0,
  overscan: 5,
};
const w = (o: Partial<WindowInput> = {}) => windowOf({ ...base, ...o });

describe('windowOf', () => {
  it('at the top: the visible rows plus the overscan below, nothing above', () => {
    // 500px / 50px = 10 rows visible, 5 more below
    expect(w()).toEqual({ start: 0, end: 15, padTop: 0, padBottom: 1985 * 50, pin: null });
  });

  it('in the middle: overscan on both sides, and the pads carry the rest of the height', () => {
    const r = w({ top: 10_000 }); // row 200 is the first visible
    expect(r).toEqual({ start: 195, end: 215, padTop: 195 * 50, padBottom: 1785 * 50, pin: null });
  });

  it('a partly visible row counts as visible (floor at the top, ceil at the bottom)', () => {
    const r = w({ top: 10_025, overscan: 0 }); // 25px into row 200, ends 25px into row 210
    expect([r.start, r.end]).toEqual([200, 211]);
  });

  it('at the tail: ends at count, no bottom pad', () => {
    const r = w({ top: 2000 * 50 - 500 });
    expect(r.end).toBe(2000);
    expect(r.padBottom).toBe(0);
    expect(r.start).toBe(1985);
  });

  it('scrolled far past the end (a stale position): an empty window, not a negative one', () => {
    const r = w({ top: 1e9 });
    expect(r).toEqual({ start: 2000, end: 2000, padTop: 100_000, padBottom: 0, pin: null });
  });

  it('count 0: nothing, no pads', () => {
    expect(w({ count: 0 })).toEqual({ start: 0, end: 0, padTop: 0, padBottom: 0, pin: null });
  });

  it('fewer rows than one screen: all of them, no pads', () => {
    expect(w({ count: 3 })).toEqual({ start: 0, end: 3, padTop: 0, padBottom: 0, pin: null });
  });

  it('the list below the fold (listTop beyond the viewport): only a few rows', () => {
    // list starts 1200px down, the viewport shows 0..500: nothing visible, overscan only
    const r = w({ listTop: 1200 });
    expect(r.start).toBe(0);
    expect(r.end).toBeLessThanOrEqual(5);
  });

  it('the list partly scrolled under the top of the page: offset is top - listTop', () => {
    const r = w({ listTop: 300, top: 1300, overscan: 0 }); // 1000px into the list
    expect([r.start, r.end]).toEqual([20, 30]);
  });

  it('a pinned row inside the window is just part of it', () => {
    expect(w({ top: 10_000, pinned: 200 }).pin).toBeNull();
    expect(w({ top: 10_000, pinned: 195 }).pin).toBeNull();
    expect(w({ top: 10_000, pinned: 214 }).pin).toBeNull();
  });

  it('a pinned row outside the window is rendered on its own, before or after', () => {
    expect(w({ top: 10_000, pinned: 3 }).pin).toBe(3);
    expect(w({ top: 10_000, pinned: 215 }).pin).toBe(215); // end is exclusive
    expect(w({ top: 10_000, pinned: 194 }).pin).toBe(194);
    expect(w({ top: 10_000, pinned: 1999 }).pin).toBe(1999);
    // the window itself is not stretched to reach it
    const r = w({ top: 10_000, pinned: 3 });
    expect([r.start, r.end]).toEqual([195, 215]);
  });

  it('ignores a pinned row that does not exist', () => {
    for (const pinned of [-1, 2000, 2.5, NaN, Infinity, undefined]) {
      expect(w({ top: 10_000, pinned }).pin).toBeNull(); // (away from the window: not "inside")
    }
    expect(w({ count: 0, pinned: 0 }).pin).toBeNull();
  });

  it('overscan widens the window on both sides, and a bad overscan is 0', () => {
    const a = w({ top: 10_000, overscan: 0 });
    const b = w({ top: 10_000, overscan: 12 });
    expect(a.start - b.start).toBe(12);
    expect(b.end - a.end).toBe(12);
    expect(w({ top: 10_000, overscan: -4 })).toEqual(a);
    expect(w({ top: 10_000, overscan: NaN })).toEqual(a);
  });

  it('a huge count costs nothing and stays small (100,000 and beyond)', () => {
    for (const count of [100_000, 10_000_000, Number.MAX_SAFE_INTEGER]) {
      const r = w({ count, top: 25 * Math.min(count, 4_000_000) });
      expect(r.end - r.start).toBeLessThanOrEqual(20);
      expect(r.end).toBeLessThanOrEqual(count);
    }
    const r = w({ count: 100_000, top: 2_500_000 });
    expect([r.start, r.end]).toEqual([49_995, 50_015]);
    expect(r.padBottom).toBe((100_000 - 50_015) * 50);
  });

  it('never holds more than MAX_WINDOW_ROWS, whatever the viewport or overscan say', () => {
    for (const o of [
      { viewH: 1e7 },
      { overscan: 1e6 },
      { viewH: Infinity },
      { overscan: Infinity },
    ]) {
      const r = w({ top: 10_000, ...o });
      expect(r.end - r.start).toBeLessThanOrEqual(MAX_WINDOW_ROWS);
      expect(r.start).toBeGreaterThanOrEqual(0);
      expect(r.end).toBeLessThanOrEqual(2000);
    }
    expect(MAX_WINDOW_ROWS).toBeLessThanOrEqual(150);
  });

  it('a cap takes the overscan first: every row that is on screen stays in the window', () => {
    for (const overscan of [50, 1_000, 1e6, Infinity]) {
      const r = w({ top: 10_000, overscan }); // rows 200..209 are on screen
      expect(r.start).toBeLessThanOrEqual(200);
      expect(r.end).toBeGreaterThanOrEqual(210);
      expect(r.end - r.start).toBeLessThanOrEqual(MAX_WINDOW_ROWS);
    }
    // overscan that fits is not cut: 10 visible + 2 * 55 = 120 is the most it can have
    const r = w({ top: 10_000, overscan: 1_000 });
    expect(r.end - r.start).toBe(MAX_WINDOW_ROWS);
  });

  it('the cap is exact: one row over it is cut, at it is not', () => {
    const at = w({ top: 10_000, overscan: 0, viewH: MAX_WINDOW_ROWS * 50 });
    expect(at.end - at.start).toBe(MAX_WINDOW_ROWS);
    const over = w({ top: 10_000, overscan: 0, viewH: (MAX_WINDOW_ROWS + 1) * 50 });
    expect(over.end - over.start).toBe(MAX_WINDOW_ROWS);
    const more = w({ top: 10_000, overscan: 0, viewH: (MAX_WINDOW_ROWS + 3) * 50 });
    expect(more.end - more.start).toBe(MAX_WINDOW_ROWS);
  });

  it('only the rows that exist count as visible when the list is partly off screen', () => {
    // the list starts 500px down the page and the viewport is 1000px: rows 0..9 are in view
    const r = w({ top: 0, listTop: 500, viewH: 1000, overscan: 1e6 });
    expect([r.start, r.end]).toEqual([0, 10 + 55]);
  });

  it('a negative or missing viewport height is an empty viewport, not a hole in the window', () => {
    expect(w({ top: 10_000, viewH: -100 })).toEqual(w({ top: 10_000, viewH: 0 }));
    expect(w({ top: 10_000, viewH: NaN })).toEqual(w({ top: 10_000, viewH: 0 }));
  });

  it('a viewport taller than the cap keeps the rows from the top of it', () => {
    const r = w({ top: 10_000, viewH: 1e7 });
    expect([r.start, r.end]).toEqual([200, 200 + MAX_WINDOW_ROWS]);
    expect(w({ top: 10_000, viewH: Infinity }).end - 200).toBe(MAX_WINDOW_ROWS);
  });

  it('pads and rows always add up to the whole list height', () => {
    for (const top of [0, 1, 777, 10_000, 99_999, 1e9]) {
      for (const count of [0, 1, 19, 2000]) {
        const r = w({ top, count });
        expect(r.padTop + (r.end - r.start) * 50 + r.padBottom).toBe(count * 50);
      }
    }
  });

  it('survives nonsense input with an empty window instead of NaN', () => {
    for (const o of [
      { rowH: 0 },
      { rowH: -5 },
      { rowH: NaN },
      { count: NaN },
      { count: -3 },
      { viewH: NaN },
      { top: NaN },
      { listTop: NaN },
    ]) {
      const r = w(o);
      for (const v of [r.start, r.end, r.padTop, r.padBottom]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
      expect(r.end).toBeGreaterThanOrEqual(r.start);
    }
    expect(w({ rowH: 0 }).end).toBe(0);
    expect(w({ count: 7.9, top: 0 }).end).toBeLessThanOrEqual(7);
  });
});

describe('readRowH', () => {
  it('reads a px length', () => {
    expect(readRowH('56px', 40)).toBe(56);
    expect(readRowH(' 84px ', 40)).toBe(84);
    expect(readRowH('72.5px', 40)).toBe(72.5);
    // the ends of the believed range are believed, a hair outside is not
    expect(readRowH('16px', 40)).toBe(16);
    expect(readRowH('400px', 40)).toBe(400);
    expect(readRowH('15.9px', 40)).toBe(40);
    expect(readRowH('400.1px', 40)).toBe(40);
  });
  it('falls back for anything that is not a sane px length', () => {
    for (const v of [
      '',
      undefined,
      'auto',
      '3rem',
      '-5px',
      '0px',
      'NaNpx',
      '1e9px',
      '4px',
      '401px',
      '999px',
      '56',
      '56px; x',
    ]) {
      expect(readRowH(v, 40)).toBe(40);
    }
  });
});

describe('visibleRange', () => {
  const base = { count: 100, rowH: 50, top: 0, viewH: 500, listTop: 0 };
  it('is the rows on screen, with no overscan and no pin', () => {
    expect(visibleRange(base)).toEqual({ first: 0, last: 10 });
    expect(visibleRange({ ...base, top: 1000 })).toEqual({ first: 20, last: 30 });
  });
  it('counts a partly visible row at both ends', () => {
    expect(visibleRange({ ...base, top: 1025 })).toEqual({ first: 20, last: 31 });
  });
  it('subtracts where the list starts on the page', () => {
    expect(visibleRange({ ...base, top: 300, listTop: 200 })).toEqual({ first: 2, last: 12 });
    // above the list: the first row is the first
    expect(visibleRange({ ...base, top: 0, listTop: 200 })).toEqual({ first: 0, last: 6 });
  });
  it('never leaves the list', () => {
    expect(visibleRange({ ...base, top: 99_999 })).toEqual({ first: 100, last: 100 });
    expect(visibleRange({ ...base, top: -500 })).toEqual({ first: 0, last: 0 });
  });
  it('is empty with no rows, no height, or nonsense', () => {
    expect(visibleRange({ ...base, count: 0 })).toEqual({ first: 0, last: 0 });
    expect(visibleRange({ ...base, rowH: 0 })).toEqual({ first: 0, last: 0 });
    expect(visibleRange({ ...base, top: NaN, viewH: NaN })).toEqual({ first: 0, last: 0 });
  });
});
