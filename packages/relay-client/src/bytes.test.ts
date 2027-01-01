// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { byteLength, concatBytes, exceedsBytes } from './bytes';

describe('byteLength', () => {
  it('counts utf-8 bytes of multibyte text', () => {
    expect(byteLength('')).toBe(0);
    expect(byteLength('abc')).toBe(3);
    expect(byteLength('é')).toBe(2);
    expect(byteLength('あいう')).toBe(9);
    expect(byteLength('😀')).toBe(4); // a surrogate pair is one 4-byte character
  });

  it('agrees with Buffer.byteLength, lone surrogates included (they encode as U+FFFD, 3 bytes)', () => {
    for (const s of [
      'plain',
      'かな漢字',
      'a😀b',
      '\ud800',
      'x\udc00y',
      '\u0000\u007f\u0080\u07ff\u0800',
    ]) {
      expect(byteLength(s), JSON.stringify(s)).toBe(Buffer.byteLength(s));
    }
  });
});

describe('concatBytes', () => {
  it('joins parts in order', () => {
    const out = concatBytes([
      Uint8Array.of(1, 2),
      Uint8Array.of(),
      Uint8Array.of(3),
      Uint8Array.of(4, 5),
    ]);
    expect(out).toBeInstanceOf(Uint8Array);
    expect([...out]).toEqual([1, 2, 3, 4, 5]);
  });

  it('returns an empty array for no parts and does not alias its inputs', () => {
    expect(concatBytes([]).byteLength).toBe(0);
    const a = Uint8Array.of(9);
    const out = concatBytes([a]);
    a[0] = 0;
    expect(out[0]).toBe(9);
  });
});

describe('exceedsBytes', () => {
  it('is exact around the limit for ASCII and multibyte text', () => {
    expect(exceedsBytes('abcd', 4)).toBe(false);
    expect(exceedsBytes('abcde', 4)).toBe(true);
    expect(exceedsBytes('あ', 3)).toBe(false); // 3 bytes, 1 code unit
    expect(exceedsBytes('あ', 2)).toBe(true);
    expect(exceedsBytes('😀', 4)).toBe(false);
    expect(exceedsBytes('😀', 3)).toBe(true); // 2 code units, 4 bytes
  });

  it('decides from the length alone when the answer is certain (no encoding of a huge string)', () => {
    // Each UTF-16 code unit takes at least one byte, so a string longer than the limit is over it.
    expect(exceedsBytes('a'.repeat(100), 99)).toBe(true);
    // At most 3 bytes per code unit: this cannot be over.
    expect(exceedsBytes('a'.repeat(10), 30)).toBe(false);
  });
});
