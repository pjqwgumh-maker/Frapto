// SPDX-License-Identifier: Apache-2.0
//
// The last line of defence between any string and the terminal. Text that reaches the view has already passed the
// display (agent-core: escape sequences and bidi controls escaped, secrets redacted); this removes what a bug or a
// forgotten path could still let through. It never ESCAPES (an approval text is already escaped by the engine and
// must be shown as the engine wrote it), it replaces: a hidden character is shown as a visible mark, not dropped.

// C0 except \n, DEL, C1, soft hyphen, Arabic letter mark, bidi controls and isolates, zero-width characters, BOM,
// line/paragraph separators, interlinear annotation, tag characters, variation selectors that carry no emoji choice
// (FE0E and FE0F stay: they are part of real emoji), the supplementary ones, and a lone surrogate (with the `u` flag
// a pair is one code point, so this class only ever matches an unpaired half)
const UNSAFE =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0d\ufeff\ufff9-\ufffb\ud800-\udfff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** More than this many combining marks on one character is not language, it is a way to draw over other rows. */
const MAX_MARKS = 3;
const STACKED_MARKS = new RegExp(`(\\p{M}{${MAX_MARKS}})\\p{M}+`, 'gu');

/** `text` with every control or invisible character replaced by `mark`, and a tab by two spaces. */
export function scrub(text: string, mark = '\ufffd'): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(UNSAFE, mark)
    .replace(STACKED_MARKS, '$1');
}

/** One line: line breaks become a visible mark too. */
export function scrubLine(text: string, mark = '\ufffd'): string {
  return scrub(text, mark).replace(/\n/g, ' ');
}

/** 1234 -> 1.2k, 1_500_000 -> 1.5M. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(Math.floor(n / 100) / 10).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(Math.floor(n / 100_000) / 10).toFixed(1).replace(/\.0$/, '')}M`;
}

/**
 * The mark every row of the real approval gate starts with in plain (screen reader) mode. Only the program writes it:
 * `neutraliseMarks` makes sure text of the model cannot.
 */
export const GATE_TAG = '[GATE]';

// a row that starts like a row of the program: the gate tag (any case, spaced, full-width), or a rail / bar glyph
const MARK_AT_START = /^\s*(?:[[［]\s*g\s*a\s*t\s*e\s*[\]］]|[▌▎█▏▕])/iu;

/**
 * Text of the model with any row that imitates a row of the program defanged: the first character of the mark
 * becomes a visible replacement mark. (Text is compared after NFKC, so full-width brackets and letters count.)
 */
export function neutraliseMarks(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!MARK_AT_START.test(line.normalize('NFKC'))) return line;
      const at = line.search(/\S/u);
      return at < 0 ? line : `${line.slice(0, at)}\ufffd${line.slice(at + 1)}`;
    })
    .join('\n');
}
