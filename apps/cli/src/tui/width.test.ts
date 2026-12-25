// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { cellWidth, padCells, truncateCells, wrapProse, wrapRows } from './width.ts';

describe('cellWidth', () => {
  it('counts ASCII as 1, Japanese and full-width forms as 2, combining marks as 0', () => {
    expect(cellWidth('abc')).toBe(3);
    expect(cellWidth('日本語')).toBe(6);
    expect(cellWidth('ｱｲｳ')).toBe(3); // half-width katakana
    expect(cellWidth('ＡＢ')).toBe(4); // full-width latin
    expect(cellWidth('가나')).toBe(4);
    expect(cellWidth('e\u0301')).toBe(1); // e + combining acute
    expect(cellWidth('ｶﾞ')).toBe(2);
  });
  it('treats emoji presentation as 2 and a ZWJ sequence as one character', () => {
    expect(cellWidth('😀')).toBe(2);
    expect(cellWidth('👨\u200d👩\u200d👧')).toBe(2);
    expect(cellWidth('❤\ufe0f')).toBe(2);
  });
  it('is 0 for control characters, so they cannot shift a layout', () => {
    expect(cellWidth('a\u0007b\u001bc')).toBe(3);
  });
});

describe('padCells and truncateCells', () => {
  it('pads by cells, not by characters', () => {
    expect(padCells('日本', 6)).toBe('日本  ');
    expect(padCells('abcdefg', 3)).toBe('abcdefg');
  });
  it('truncates on a character boundary with an ellipsis', () => {
    expect(truncateCells('日本語のテキスト', 7)).toBe('日本語…');
    expect(cellWidth(truncateCells('日本語のテキスト', 7))).toBeLessThanOrEqual(7);
    expect(truncateCells('short', 10)).toBe('short');
  });
});

describe('wrapRows', () => {
  it('wraps by cells and never leaves half of a full-width character', () => {
    const rows = wrapRows('日本語のテキスト', 5);
    expect(rows.map((r) => r.text)).toEqual(['日本', '語の', 'テキ', 'スト']);
    for (const r of rows) expect(cellWidth(r.text)).toBeLessThanOrEqual(5);
  });
  it('a newline starts a row and rows know where they start', () => {
    const rows = wrapRows('ab\ncd\n', 10);
    expect(rows).toEqual([
      { text: 'ab', start: 0 },
      { text: 'cd', start: 3 },
      { text: '', start: 6 },
    ]);
  });
  it('is linear on a very long line', () => {
    const t0 = performance.now();
    const rows = wrapRows('x'.repeat(200_000), 80);
    expect(rows.length).toBe(2500);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});

describe('wrapProse', () => {
  const fits = (rows: string[], w: number): boolean => rows.every((r) => cellWidth(r) <= w);

  it('breaks at a space and drops it: no row starts with the space it was broken at', () => {
    const rows = wrapProse('The body is parsed before the status is checked', 20);
    expect(rows).toEqual(['The body is parsed', 'before the status is', 'checked']);
    expect(rows.some((r) => r.startsWith(' ') || r.endsWith(' '))).toBe(false);
  });

  it('keeps leading indentation and inner runs of spaces, and a newline always starts a row', () => {
    expect(wrapProse('    indented  code\n\nnext', 40)).toEqual(['    indented  code', '', 'next']);
  });

  it('cuts a word that is longer than a row, without losing a character', () => {
    const rows = wrapProse('x'.repeat(25), 10);
    expect(rows).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });

  it('breaks Japanese between characters, never splits a wide one, and keeps 。 off the start of a row', () => {
    const text = '本文を解析する前にステータスを確認するように変更します。呼び出し元も確認します。';
    for (const w of [10, 11, 20, 40]) {
      const rows = wrapProse(text, w);
      expect(fits(rows, w)).toBe(true);
      expect(rows.join('')).toBe(text);
      expect(rows.every((r) => !/^[。、]/.test(r))).toBe(true);
    }
  });

  it('mixes scripts and never loses text other than the break spaces', () => {
    const text = 'fetchJson は HTTP エラーを握りつぶします。fix it now';
    const rows = wrapProse(text, 16);
    expect(fits(rows, 16)).toBe(true);
    expect(rows.join(' ').replace(/\s+/g, '')).toBe(text.replace(/\s+/g, ''));
  });

  it('the narrowest width still terminates', () => {
    expect(wrapProse('日本語 abc', 2).join('')).toBe('日本語abc');
  });
});
