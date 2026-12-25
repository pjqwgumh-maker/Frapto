// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { diffRows, hunks, joinLike, merge3, splitLines } from './lines';

const L = (s: string) => splitLines(s);

describe('splitLines', () => {
  it('splits on newlines and ignores one trailing newline', () => {
    expect(L('a\nb\n')).toEqual(['a', 'b']);
    expect(L('a\r\nb')).toEqual(['a', 'b']);
    expect(L('')).toEqual([]);
  });
});

describe('hunks', () => {
  it('is empty for equal texts', () => {
    expect(hunks(L('a\nb'), L('a\nb'))).toEqual([]);
  });
  it('finds a changed, an added and a removed region', () => {
    expect(hunks(['a', 'b', 'c', 'd'], ['a', 'B', 'c', 'd', 'e'])).toEqual([
      { aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
      { aStart: 4, aEnd: 4, bStart: 4, bEnd: 5 },
    ]);
    expect(hunks(['a', 'b', 'c'], ['a', 'c'])).toEqual([
      { aStart: 1, aEnd: 2, bStart: 1, bEnd: 1 },
    ]);
  });
  it('falls back to one coarse hunk for a huge middle', () => {
    const a = Array.from({ length: 4000 }, (_v, i) => `a${i}`);
    const b = Array.from({ length: 4000 }, (_v, i) => `b${i}`);
    expect(hunks(a, b)).toEqual([{ aStart: 0, aEnd: 4000, bStart: 0, bEnd: 4000 }]);
  });
});

describe('diffRows', () => {
  it('lists context, removed and added lines with line numbers of each side', () => {
    const rows = diffRows(L('a\nb\nc'), L('a\nB\nc'));
    expect(rows.map((r) => [r.kind, r.text, r.theirsLine, r.mineLine])).toEqual([
      ['same', 'a', 1, 1],
      ['theirs', 'b', 2, undefined],
      ['mine', 'B', undefined, 2],
      ['same', 'c', 3, 3],
    ]);
  });
});

describe('merge3', () => {
  const base = L('a\nb\nc\nd\ne');
  it('lays non-overlapping edits of both sides together', () => {
    const mine = L('a\nB\nc\nd\ne');
    const theirs = L('a\nb\nc\nd\nE');
    expect(merge3(base, mine, theirs)).toEqual({ ok: true, lines: L('a\nB\nc\nd\nE') });
  });
  it('takes the other side when only one changed', () => {
    expect(merge3(base, base, L('x\nb\nc\nd\ne'))).toEqual({ ok: true, lines: L('x\nb\nc\nd\ne') });
    expect(merge3(base, L('x\nb\nc\nd\ne'), base)).toEqual({ ok: true, lines: L('x\nb\nc\nd\ne') });
  });
  it('reports a conflict when both changed the same lines differently', () => {
    expect(merge3(base, L('a\nM\nc\nd\ne'), L('a\nT\nc\nd\ne'))).toEqual({ ok: false });
  });
  it('accepts the same change on both sides', () => {
    expect(merge3(base, L('a\nS\nc\nd\ne'), L('a\nS\nc\nd\ne'))).toEqual({
      ok: true,
      lines: L('a\nS\nc\nd\ne'),
    });
  });
  it('keeps both insertions at different places', () => {
    const mine = L('a\nb\nm\nc\nd\ne');
    const theirs = L('t\na\nb\nc\nd\ne');
    expect(merge3(base, mine, theirs)).toEqual({ ok: true, lines: L('t\na\nb\nm\nc\nd\ne') });
  });
});

describe('merge3 details', () => {
  const L = (s: string) => splitLines(s);
  it('an insertion made identically on both sides appears once', () => {
    const r = merge3(L('a\nb\n'), L('a\nX\nb\n'), L('a\nX\nb\nz\n'));
    expect(r).toEqual({ ok: true, lines: L('a\nX\nb\nz\n') });
    const r2 = merge3(L('a\nb\n'), L('a\nX\nb\nm\n'), L('a\nX\nb\n'));
    expect(r2).toEqual({ ok: true, lines: L('a\nX\nb\nm\n') });
  });
  it('joinLike keeps the line ending of the file it was read from', () => {
    expect(joinLike(['a', 'b'], 'x\r\ny\r\n', true)).toBe('a\r\nb\r\n');
    expect(joinLike(['a', 'b'], 'x\ny\n', false)).toBe('a\nb');
  });
});
