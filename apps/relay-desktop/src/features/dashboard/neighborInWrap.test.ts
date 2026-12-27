// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { neighborInWrap, type WrapRect } from './neighborInWrap';

/** Items of width 10 laid out left to right, `perRow` to a row, rows 20 apart. */
const grid = (n: number, perRow: number): WrapRect[] =>
  Array.from({ length: n }, (_, i) => ({
    top: Math.floor(i / perRow) * 20,
    left: (i % perRow) * 10,
    width: 10,
  }));

describe('neighborInWrap', () => {
  it('one row: up and down stay where they are', () => {
    const r = grid(5, 5);
    expect(neighborInWrap(r, 2, 'up')).toBe(2);
    expect(neighborInWrap(r, 2, 'down')).toBe(2);
  });

  it('two rows: down goes to the item below, up to the item above', () => {
    const r = grid(8, 4); // rows: 0-3, 4-7
    expect(neighborInWrap(r, 1, 'down')).toBe(5);
    expect(neighborInWrap(r, 6, 'up')).toBe(2);
    expect(neighborInWrap(r, 0, 'down')).toBe(4);
  });

  it('the first row cannot go up and the last row cannot go down', () => {
    const r = grid(8, 4);
    expect(neighborInWrap(r, 3, 'up')).toBe(3);
    expect(neighborInWrap(r, 7, 'down')).toBe(7);
  });

  it('a short last row: lands on the closest column, not past the end', () => {
    const r = grid(6, 4); // rows: 0-3, 4-5
    expect(neighborInWrap(r, 3, 'down')).toBe(5);
    expect(neighborInWrap(r, 1, 'down')).toBe(5);
    expect(neighborInWrap(r, 0, 'down')).toBe(4);
    expect(neighborInWrap(r, 5, 'up')).toBe(1);
  });

  it('three rows walk one row at a time', () => {
    const r = grid(9, 3);
    expect(neighborInWrap(r, 1, 'down')).toBe(4);
    expect(neighborInWrap(r, 4, 'down')).toBe(7);
    expect(neighborInWrap(r, 7, 'up')).toBe(4);
  });

  it('rows whose tops differ by sub-pixels are one row', () => {
    const r: WrapRect[] = [
      { top: 0, left: 0, width: 10 },
      { top: 0.4, left: 10, width: 10 },
      { top: 20, left: 0, width: 10 },
    ];
    expect(neighborInWrap(r, 1, 'down')).toBe(2);
    expect(neighborInWrap(r, 0, 'up')).toBe(0);
    expect(neighborInWrap(r, 0, 'down')).toBe(2); // not item 1, which only sits 0.4px lower
    expect(neighborInWrap(r, 2, 'up')).toBe(0); // the first of the row above, nearest the column
  });

  it('ragged rows: the nearest centre counts, width included; a tie takes the first', () => {
    const r: WrapRect[] = [
      { top: 0, left: 10, width: 10 }, // centre 15
      { top: 20, left: 0, width: 10 }, // centre 5
      { top: 20, left: 12, width: 30 }, // centre 27
    ];
    expect(neighborInWrap(r, 0, 'down')).toBe(1);
    const tie: WrapRect[] = [
      { top: 0, left: 5, width: 10 }, // centre 10
      { top: 20, left: 0, width: 10 }, // centre 5
      { top: 20, left: 10, width: 10 }, // centre 15
    ];
    expect(neighborInWrap(tie, 0, 'down')).toBe(1);
  });

  it('empty and out-of-range input return from unchanged', () => {
    expect(neighborInWrap([], 0, 'down')).toBe(0);
    expect(neighborInWrap(grid(3, 1), 7, 'up')).toBe(7);
    expect(neighborInWrap(grid(3, 1), -1, 'down')).toBe(-1);
  });
});
