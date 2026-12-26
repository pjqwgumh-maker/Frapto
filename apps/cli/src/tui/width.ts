// SPDX-License-Identifier: Apache-2.0
//
// Cell widths for layout that Ink does not do for us: the input editor wraps its own rows (so that the terminal cursor,
// and with it the input method's composition window, can be put on the right cell), and the ledger pads its columns.
// Full-width characters (Japanese, Korean, Chinese, full-width forms) and most emoji take 2 cells; combining marks,
// variation selectors and zero-width joiners take 0. Ink measures the same way for what it wraps itself.

const segmenter: Intl.Segmenter | undefined =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** The user-perceived characters of `text` (a combining sequence or an emoji sequence is one). */
export function graphemes(text: string): string[] {
  if (text === '') return [];
  // printable ASCII: every character is one grapheme (the common case, and the segmenter is slow)
  if (PRINTABLE_ASCII.test(text)) return text.split('');
  if (segmenter === undefined) return Array.from(text);
  const out: string[] = [];
  for (const s of segmenter.segment(text)) out.push(s.segment);
  return out;
}

const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1b000, 0x1b2ff],
  [0x1f200, 0x1f2ff],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd],
];

const ZERO = /^[\p{M}\p{Cf}\u{fe00}-\u{fe0f}\u{e0100}-\u{e01ef}]+$/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}|\u{fe0f}/u;

function isWide(cp: number): boolean {
  for (const [lo, hi] of WIDE) {
    if (cp < lo) return false;
    if (cp <= hi) return true;
  }
  return false;
}

/** Cells taken by one grapheme (0, 1 or 2). */
export function graphemeWidth(g: string): number {
  if (g === '') return 0;
  const cp = g.codePointAt(0) ?? 0;
  if (cp >= 0x20 && cp < 0x7f) return 1;
  if (cp === 0x09) return 1; // a tab never reaches layout (it is replaced first); count it as one
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (ZERO.test(g)) return 0;
  // half-width kana and their voiced marks (ﾞ ﾟ) form one grapheme but take a cell each
  if (cp >= 0xff61 && cp <= 0xff9f) return [...g].length;
  if (cp < 0x300) return 1;
  if (isWide(cp) || EMOJI_PRESENTATION.test(g)) return 2;
  return 1;
}

/** Cells taken by `text` on one line (a newline counts as 0: measure lines one by one). */
export function cellWidth(text: string): number {
  let n = 0;
  for (const g of graphemes(text)) n += graphemeWidth(g);
  return n;
}

/** Pads with spaces on the right up to `cells` (never cuts). */
export function padCells(text: string, cells: number): string {
  const w = cellWidth(text);
  return w >= cells ? text : text + ' '.repeat(cells - w);
}

/** Cuts to at most `cells` cells, ending in `ellipsis` when something was dropped. */
export function truncateCells(text: string, cells: number, ellipsis = '…'): string {
  if (cellWidth(text) <= cells) return text;
  const room = Math.max(0, cells - cellWidth(ellipsis));
  let out = '';
  let used = 0;
  for (const g of graphemes(text)) {
    const w = graphemeWidth(g);
    if (used + w > room) break;
    out += g;
    used += w;
  }
  return out + ellipsis;
}

export interface Row {
  /** The text of the row, no newline. */
  text: string;
  /** Index in the source string where this row starts (UTF-16 units). */
  start: number;
}

/**
 * Hard-wraps `text` into rows of at most `width` cells. A newline starts a row; a character that does not fit
 * starts the next one (a full-width character is never split, and never left half in the last cell). Words are not
 * kept together: this is an editor, where the cursor must be able to sit on every character.
 */
export function wrapRows(text: string, width: number): Row[] {
  const w = Math.max(2, Math.floor(width));
  const rows: Row[] = [];
  let line = '';
  let used = 0;
  let start = 0;
  let index = 0;
  for (const g of graphemes(text)) {
    if (g === '\n') {
      rows.push({ text: line, start });
      line = '';
      used = 0;
      index += 1;
      start = index;
      continue;
    }
    const gw = graphemeWidth(g);
    if (used + gw > w && used > 0) {
      rows.push({ text: line, start });
      line = '';
      used = 0;
      start = index;
    }
    line += g;
    used += gw;
    index += g.length;
  }
  rows.push({ text: line, start });
  return rows;
}

// Characters that must not start a row in Japanese and Chinese text (closing brackets, stops, the long vowel mark).
const NO_LINE_START = /^[、。，．，）］｝〉》」』】〕！？：；ゝゞー・…‥％)\]}!?,.:;]$/u;

/**
 * Wraps prose to rows of at most `width` cells, for reading: a break falls on a space (which is dropped, so a row
 * never starts with the space it was broken at) or between two wide characters; a word longer than a row is cut. A
 * closing mark of Japanese text is never left at the start of a row: the character before it comes down with it.
 * Leading spaces of a paragraph and runs of spaces inside a row are kept (code, lists). `\n` always starts a row.
 */
export function wrapProse(text: string, width: number): string[] {
  const w = Math.max(2, Math.floor(width));
  const out: string[] = [];
  for (const para of text.split('\n')) {
    // tokens: a run of non-space narrow characters (a word), one wide character, or a run of spaces
    const tokens: { s: string; w: number; space: boolean }[] = [];
    let word = '';
    let ww = 0;
    const flush = (): void => {
      if (word !== '') tokens.push({ s: word, w: ww, space: false });
      word = '';
      ww = 0;
    };
    for (const g of graphemes(para)) {
      const gw = graphemeWidth(g);
      if (g === ' ' || g === '\t') {
        flush();
        const last = tokens[tokens.length - 1];
        if (last?.space === true) {
          last.s += g;
          last.w += gw;
        } else tokens.push({ s: g, w: gw, space: true });
      } else if (gw >= 2) {
        flush();
        tokens.push({ s: g, w: gw, space: false });
      } else {
        word += g;
        ww += gw;
      }
    }
    flush();

    let row: typeof tokens = [];
    let used = 0;
    const emit = (): void => {
      // the spaces a row was broken at are dropped
      while ((row[row.length - 1] as { space: boolean } | undefined)?.space === true) row.pop();
      out.push(row.map((x) => x.s).join(''));
      row = [];
      used = 0;
    };
    const push = (tk: { s: string; w: number; space: boolean }): void => {
      row.push(tk);
      used += tk.w;
    };
    for (const tk of tokens) {
      if (tk.space) {
        if (used + tk.w > w) {
          emit(); // the break falls on this space: it is dropped
        } else push(tk);
        continue;
      }
      if (tk.w > w) {
        // a word longer than a row: fill the rest of this row, then whole rows
        for (const g of graphemes(tk.s)) {
          const gw = graphemeWidth(g);
          if (used + gw > w) emit();
          push({ s: g, w: gw, space: false });
        }
        continue;
      }
      if (used + tk.w > w) {
        const carry: typeof tokens = [];
        if (NO_LINE_START.test(tk.s) && row.length > 1) {
          const prev = row[row.length - 1] as { s: string; w: number; space: boolean };
          if (!prev.space) {
            row.pop();
            used -= prev.w;
            carry.push(prev);
          }
        }
        emit();
        for (const c of carry) push(c);
      }
      push(tk);
    }
    // the last row of a paragraph: keep spaces only when the row is all there is (a blank line stays blank)
    out.push(
      row
        .map((x) => x.s)
        .join('')
        .replace(/\s+$/, ''),
    );
  }
  return out;
}
