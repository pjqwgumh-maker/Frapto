// SPDX-License-Identifier: Apache-2.0
// Characters the person cannot see, or that read as something else, in text that came from the peer (a path, a command, the
// model's description). The server already escapes most of them and counts them (`hazards`); this is the second look of the
// Desktop, so a server that missed one cannot make it invisible here. A plain newline and a tab are not hidden: a command
// may have lines.
//
// Listed: C0 and C1 controls except LF and TAB (ESC, CR, NUL, DEL ...), no-break and other odd spaces, soft hyphen,
// Arabic letter mark, invisible formatting (zero width, joiners, direction marks and overrides, isolates, word joiner,
// invisible operators), the ideographic space, the byte order mark, the specials block, tag characters, and a lone surrogate
// (which is not text at all).
export const HIDDEN_CHAR =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u00ad\u061c\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb\ufffe\uffff\u{e0000}-\u{e0fff}\ud800-\udfff]/u;

/** Whether `text` holds a character of the list above. Anything that is not a string holds none. */
export function hasHidden(text: unknown): boolean {
  return typeof text === 'string' && HIDDEN_CHAR.test(text);
}
