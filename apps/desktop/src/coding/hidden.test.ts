// SPDX-License-Identifier: Apache-2.0
// hidden.ts: characters that draw nothing (or a blank cell) in text that came from the peer.
import { describe, expect, it } from 'vitest';
import { hasHidden } from './hidden';
import { sanitizeShown } from './explain';

const cp = (n: number) => String.fromCodePoint(n);
const range = (a: number, b: number): number[] =>
  Array.from({ length: b - a + 1 }, (_v, i) => a + i);

const INVISIBLE: [string, number[]][] = [
  ['combining grapheme joiner', [0x034f]],
  ['hangul choseong/jungseong filler', [0x115f, 0x1160]],
  ['khmer inherent vowels', [0x17b4, 0x17b5]],
  ['mongolian free variation selectors and vowel separator', range(0x180b, 0x180f)],
  ['braille pattern blank', [0x2800]],
  ['hangul filler', [0x3164, 0xffa0]],
  ['variation selectors, including the emoji one', range(0xfe00, 0xfe0f)],
  ['shorthand format controls', range(0x1bca0, 0x1bca3)],
  ['musical format controls', range(0x1d173, 0x1d17a)],
  [
    'tag characters and variation selector supplement',
    [0xe0000, 0xe0001, 0xe0020, 0xe007f, 0xe0100, 0xe01ef],
  ],
  ['zero width, direction, word joiner', [0x200b, 0x200d, 0x200e, 0x202e, 0x2060, 0x2066]],
  ['no-break and ideographic space, bom, soft hyphen', [0x00a0, 0x3000, 0xfeff, 0x00ad]],
];

describe('hasHidden', () => {
  it.each(INVISIBLE.flatMap(([n, cs]) => cs.map((c) => [n, c] as const)))(
    '%s: U+%s is hidden',
    (_n, c) => {
      expect(hasHidden(`a${cp(c)}b`)).toBe(true);
    },
  );
  it('plain text, a newline, a tab, Japanese and an ordinary emoji are not hidden', () => {
    for (const t of ['', 'ls -la', 'a\nb\tc', 'ファイル 日本語', 'ok 👍'])
      expect(hasHidden(t), t).toBe(false);
  });
  it('a value that is not a string holds none', () => {
    for (const v of [undefined, null, 5, {}, ['\u202e']]) expect(hasHidden(v)).toBe(false);
  });
  it('is shown as a visible code, and counted, by sanitizeShown', () => {
    const r = sanitizeShown('a\u3164b\u2800c', 50);
    expect(r).toEqual({ text: 'a\\u{3164}b\\u{2800}c', cut: false, hidden: 2 });
  });
});
