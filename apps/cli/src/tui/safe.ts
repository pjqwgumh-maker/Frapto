// SPDX-License-Identifier: Apache-2.0
//
// The last line of defence between any string and the terminal. Text that reaches the view has already passed the
// display (agent-core: escape sequences and bidi controls escaped, secrets redacted); this removes what a bug or a
// forgotten path could still let through. It never ESCAPES (an approval text is already escaped by the engine and
// must be shown as the engine wrote it), it replaces: a hidden character is shown as a visible mark, not dropped.

// C0 except \n, DEL, C1, soft hyphen, Arabic letter mark, bidi controls and isolates, zero-width characters, BOM,
// line/paragraph separators, interlinear annotation, tag characters
const UNSAFE =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** `text` with every control or invisible character replaced by `mark`, and a tab by two spaces. */
export function scrub(text: string, mark = '\ufffd'): string {
  return text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(UNSAFE, mark);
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
