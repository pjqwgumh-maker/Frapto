// SPDX-License-Identifier: Apache-2.0

/**
 * Windowing for a long list: which rows to put in the DOM. Pure, O(1) in the number of
 * rows, and bounded: whatever the viewport, overscan or count say, at most MAX_WINDOW_ROWS
 * rows (plus one pinned row) are ever asked for.
 */
export const MAX_WINDOW_ROWS = 120;

/** The row height when the list's own `--log-row-h` cannot be read (keep it equal to logs.css). */
export const DEFAULT_ROW_H = 56;

/** A row height that is not a sane length is not believed. */
const ROW_H_MIN = 16;
const ROW_H_MAX = 400;

export interface WindowInput {
  /** Rows in the list. */
  count: number;
  /** Height of every row, px (rows are fixed height; that is what makes this O(1)). */
  rowH: number;
  /** How far the page is scrolled, px (`scrollY`). */
  top: number;
  /** Height of the viewport, px. */
  viewH: number;
  /** Where the list starts on the page, px from the top of the page. */
  listTop: number;
  /** Rows to render beyond the visible ones, on each side. */
  overscan: number;
  /** A row that must be rendered wherever it is: the one with focus, or the keyboard's target. */
  pinned?: number | undefined;
}

export interface RowWindow {
  /** First row to render. */
  start: number;
  /** One past the last row to render. */
  end: number;
  /** Height of the rows before `start`. */
  padTop: number;
  /** Height of the rows from `end` on. */
  padBottom: number;
  /** A pinned row outside [start, end), to be rendered on its own; else null. */
  pin: number | null;
}

const empty: RowWindow = { start: 0, end: 0, padTop: 0, padBottom: 0, pin: null };

const finite = (n: number | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) ? n : 0;
const clamp = (n: number, lo: number, hi: number): number => Math.min(Math.max(n, lo), hi);

export function windowOf(p: WindowInput): RowWindow {
  const count = Math.max(0, Math.floor(finite(p.count)));
  const rowH = finite(p.rowH);
  if (count === 0 || rowH <= 0) return empty;

  const viewH = Number.isNaN(p.viewH) ? 0 : Math.max(0, p.viewH);
  const offset = finite(p.top) - finite(p.listTop);
  const first = Math.floor(offset / rowH);
  const last = Math.ceil((offset + viewH) / rowH);

  // The rows that are really on screen come first: the cap takes overscan away before it
  // takes a visible row (only a viewport taller than the cap itself loses any).
  const visible = clamp(last, 0, count) - clamp(first, 0, count);
  const room = Math.max(0, Math.floor((MAX_WINDOW_ROWS - visible) / 2));
  const overscan = p.overscan > 0 ? Math.min(Math.floor(p.overscan), room) : 0;
  const start = clamp(first - overscan, 0, count);
  const end =
    visible > MAX_WINDOW_ROWS ? start + MAX_WINDOW_ROWS : clamp(last + overscan, 0, count);

  const pinned = p.pinned;
  const pin =
    typeof pinned === 'number' &&
    Number.isInteger(pinned) &&
    pinned >= 0 &&
    pinned < count &&
    (pinned < start || pinned >= end)
      ? pinned
      : null;

  return { start, end, padTop: start * rowH, padBottom: (count - end) * rowH, pin };
}

/** A CSS length in px, inside a sane range; anything else is the fallback. */
export function readRowH(value: string | undefined, fallback: number): number {
  const v = value?.trim() ?? '';
  if (!/^\d+(\.\d+)?px$/.test(v)) return fallback;
  const n = Number.parseFloat(v);
  return n >= ROW_H_MIN && n <= ROW_H_MAX ? n : fallback;
}

/**
 * The rows that show on screen, as [first, last): the first row with any part in view, and
 * one past the last. Not the window (no overscan, no pin): it says where the reader is.
 */
export function visibleRange(
  p: Pick<WindowInput, 'count' | 'rowH' | 'top' | 'viewH' | 'listTop'>,
): { first: number; last: number } {
  const count = Math.max(0, Math.floor(finite(p.count)));
  const rowH = finite(p.rowH);
  if (count === 0 || rowH <= 0) return { first: 0, last: 0 };
  const viewH = Number.isNaN(p.viewH) ? 0 : Math.max(0, p.viewH);
  const offset = finite(p.top) - finite(p.listTop);
  return {
    first: clamp(Math.floor(offset / rowH), 0, count),
    last: clamp(Math.ceil((offset + viewH) / rowH), 0, count),
  };
}
