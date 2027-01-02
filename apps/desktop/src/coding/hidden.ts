// SPDX-License-Identifier: Apache-2.0
// Characters the person cannot see, or that read as something else, in text that came from the peer (a path, a command, the
// model's description). The server already escapes most of them and counts them (`hazards`); this is the second look of the
// Desktop, so a server that missed one cannot make it invisible here. A plain newline and a tab are not hidden: a command
// may have lines.
//
// Listed: C0 and C1 controls except LF and TAB (ESC, CR, NUL, DEL ...), no-break and other odd spaces, soft hyphen,
// Arabic letter mark, invisible formatting (zero width, joiners, direction marks and overrides, isolates, word joiner,
// invisible operators), the ideographic space, the byte order mark, the specials block, tag characters, and a lone surrogate
// (which is not text at all). Also the characters that draw nothing or a blank cell: combining grapheme joiner, Hangul and
// Khmer fillers, Mongolian free variation selectors, the braille blank, the ideographic Hangul filler, every variation
// selector (U+FE00-FE0F; the supplement U+E0100.. is in the tag block), shorthand and musical format controls.
export const HIDDEN_CHAR =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180b-\u180f\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffe\uffff\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}\ud800-\udfff]/u;

/** Whether `text` holds a character of the list above. Anything that is not a string holds none. */
export function hasHidden(text: unknown): boolean {
  return typeof text === 'string' && HIDDEN_CHAR.test(text);
}
