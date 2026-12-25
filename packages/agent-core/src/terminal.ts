// SPDX-License-Identifier: Apache-2.0
//
// Text that came from a model, a file or a command is untrusted. Written to a
// terminal as it is, it can retitle the window (OSC 0), rewrite the clipboard
// (OSC 52), switch screens (CSI ?1049h), paint a fake approval prompt, or use
// direction-changing characters to make a command read differently from what
// it does. Everything here is a linear scan with no backtracking.

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const ST_C1 = 0x9c;

/** One test that rules out almost every input: if it does not match, nothing needs doing. */
const NEEDS_WORK =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ud800-\udfff\u2028\u2029]/;

/**
 * BMP code units that print nothing or change direction: LRM/RLM/ALM, the
 * zero-width characters (U+200B-200D incl. ZWJ/ZWNJ), the bidi embeddings,
 * overrides and isolates, the invisible operators, the Mongolian vowel
 * separator and the BOM.
 */
function isInvisible(c: number): boolean {
  return (
    (c >= 0x200b && c <= 0x200f) ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2060 && c <= 0x2064) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0x061c ||
    c === 0x180e ||
    c === 0xfeff
  );
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** U+E0000-E03FF: Unicode tag characters and the variation selector supplement. */
const isTagHigh = (c: number): boolean => c === 0xdb40;

/** Index just after a CSI body (parameters, intermediates, one final byte) starting at `j`. */
function skipCsi(text: string, j: number): number {
  const n = text.length;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 0x40 && c <= 0x7e) return j + 1; // final byte
    if (c >= 0x20 && c <= 0x3f)
      j++; // parameter or intermediate byte
    else return j; // anything else cancels the sequence and is handled normally
  }
  return n;
}

/**
 * Index just after a string sequence (OSC, DCS, APC, PM, SOS) whose body
 * starts at `j`. ST (ESC \ or U+009C) ends any of them; BEL also ends an OSC.
 * CAN and SUB cancel it. A bare ESC cancels it and starts a new sequence.
 * An unterminated string runs to the end of the text.
 */
function skipString(text: string, j: number, isOsc: boolean): number {
  const n = text.length;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c === BEL && isOsc) return j + 1;
    if (c === ST_C1 || c === CAN || c === SUB) return j + 1;
    if (c === ESC) return text.charCodeAt(j + 1) === 0x5c ? j + 2 : j;
    j++;
  }
  return n;
}

/** Index just after the escape sequence whose ESC is at `i`. */
function skipEscape(text: string, i: number): number {
  const n = text.length;
  let j = i + 1;
  if (j >= n) return n;
  const c = text.charCodeAt(j);
  if (c === 0x5b) return skipCsi(text, j + 1); // [
  if (c === 0x5d) return skipString(text, j + 1, true); // ]
  if (c === 0x50 || c === 0x5f || c === 0x5e || c === 0x58) return skipString(text, j + 1, false); // P _ ^ X
  if (c >= 0x20 && c <= 0x2f) {
    // ESC ( B, ESC # 8 ...: intermediates then one final byte
    while (j < n && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j++;
    if (j < n && text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x7e) j++;
    return j;
  }
  if (c >= 0x30 && c <= 0x7e) return j + 1; // ESC c, ESC 7, ESC =, lone ST ...
  return j; // ESC before a control or a non-ASCII character: drop the ESC alone
}

/**
 * Makes text safe to write to a terminal. Removes whole CSI, OSC (BEL or ST
 * terminated), DCS, APC, PM and SOS sequences, the C1 forms of the same
 * (U+009B, U+009D, U+0090 ...), every other C0 (except \n and \t), DEL and C1
 * control, bidi controls, zero-width characters, tag characters and lone
 * surrogates. A lone \r becomes \n; \r\n is kept. A truncated sequence is
 * removed, never left half-written. The result never contains ESC.
 *
 * Zero-width joiners go too, so multi-part emoji (family, flags built with
 * ZWJ) render as their parts: a deliberate trade for not letting invisible
 * characters hide inside a command or file name.
 */
export function sanitizeForTerminal(text: string): string {
  if (!NEEDS_WORK.test(text) && !text.includes('\r')) return text;
  const n = text.length;
  let out = '';
  let run = 0; // start of the pending clean run
  let i = 0;
  const cut = (to: number, resume: number, insert = ''): void => {
    out += text.slice(run, to) + insert;
    run = resume;
    i = resume;
  };
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c < 0x7f) {
      i++;
    } else if (c === 0x09 || c === 0x0a) {
      i++;
    } else if (c >= 0xa0 && c < 0xd800) {
      if (isInvisible(c)) cut(i, i + 1);
      else i++;
    } else if (isHigh(c)) {
      const next = text.charCodeAt(i + 1);
      if (!isLow(next))
        cut(i, i + 1); // lone high surrogate
      else if (isTagHigh(c))
        cut(i, i + 2); // tag character / variation selector supplement
      else i += 2;
    } else if (isLow(c)) {
      cut(i, i + 1); // lone low surrogate (a valid pair is consumed above)
    } else if (c === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) {
        i += 2; // CRLF stays as it is
      } else {
        cut(i, i + 1, '\n');
      }
    } else if (c === ESC) {
      cut(i, skipEscape(text, i));
    } else if (c === 0x9b) {
      cut(i, skipCsi(text, i + 1));
    } else if (c === 0x9d) {
      cut(i, skipString(text, i + 1, true));
    } else if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
      cut(i, skipString(text, i + 1, false));
    } else if (c >= 0xe000) {
      if (isInvisible(c))
        cut(i, i + 1); // U+FEFF
      else i++; // private use area, specials, and the like: plain text
    } else {
      cut(i, i + 1); // any other C0, DEL or C1 control
    }
  }
  return out + text.slice(run);
}

const hex = (n: number, width: number): string => n.toString(16).padStart(width, '0');

/**
 * The escaped form of the character at `i` (null when it is shown as it is)
 * and how many code units it spans. Shared by the display escaper.
 */
function displayForm(text: string, i: number): { s: string | null; len: number } {
  const c = text.charCodeAt(i);
  if (c === 0x09 || c === 0x0a) return { s: null, len: 1 };
  if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return { s: `\\x${hex(c, 2)}`, len: 1 };
  if (isInvisible(c) || c === 0x2028 || c === 0x2029) return { s: `\\u${hex(c, 4)}`, len: 1 };
  if (isHigh(c)) {
    const next = text.charCodeAt(i + 1);
    if (!isLow(next)) return { s: `\\u${hex(c, 4)}`, len: 1 };
    if (isTagHigh(c)) {
      const cp = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      return { s: `\\u{${hex(cp, 5)}}`, len: 2 };
    }
    return { s: null, len: 2 };
  }
  if (isLow(c)) return { s: `\\u${hex(c, 4)}`, len: 1 };
  return { s: null, len: 1 };
}

/**
 * For the approval screen: shows what is there instead of removing it. ESC
 * becomes `\x1b`, other C0/DEL/C1 controls `\xNN` (a CR is `\x0d`), bidi
 * controls, zero-width characters and line separators `\u202e`, tag
 * characters `\u{e0041}`. Newline and tab stay. The mapping is reversible: a
 * backslash is doubled when what follows it would otherwise read as an
 * escape, so a command that really contains the text `\x1b` looks different
 * from one that contains an ESC byte. The output holds nothing a terminal acts on.
 */
export function escapeForDisplay(text: string): string {
  if (!NEEDS_WORK.test(text) && !text.includes('\\')) return text;
  const n = text.length;
  let out = '';
  let run = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) {
      // Double the backslash if the next output character would be x, u or \.
      const nextIsAmbiguous = (() => {
        if (i + 1 >= n) return false;
        const d = text.charCodeAt(i + 1);
        if (d === 0x78 || d === 0x75 || d === 0x5c) return true;
        return displayForm(text, i + 1).s !== null;
      })();
      if (nextIsAmbiguous) {
        out += text.slice(run, i) + '\\\\';
        run = i + 1;
      }
      i++;
      continue;
    }
    if (c >= 0x20 && c < 0x7f) {
      i++;
      continue;
    }
    const f = displayForm(text, i);
    if (f.s === null) {
      i += f.len;
    } else {
      out += text.slice(run, i) + f.s;
      i += f.len;
      run = i;
    }
  }
  return out + text.slice(run);
}

/** Index after `count` code points from the start, or the end of the text. */
function advance(text: string, count: number): number {
  let i = 0;
  for (let k = 0; k < count && i < text.length; k++) {
    i += isHigh(text.charCodeAt(i)) && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
  }
  return i;
}

/** Index where the last `count` code points start. */
function retreat(text: string, count: number): number {
  let i = text.length;
  for (let k = 0; k < count && i > 0; k++) {
    i -= isLow(text.charCodeAt(i - 1)) && i >= 2 && isHigh(text.charCodeAt(i - 2)) ? 2 : 1;
  }
  return i;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (isHigh(text.charCodeAt(i)) && isLow(text.charCodeAt(i + 1))) i++;
    count++;
  }
  return count;
}

/**
 * Cuts `text` to `max` code points: the first `max * headRatio` (default 2/3)
 * and the rest from the end, with a marker that says how many were left out.
 * Counts and cuts by code point, so a surrogate pair is never split. The marker
 * is extra: the result is `max` characters plus the marker.
 */
export function capText(
  text: string,
  max: number,
  headRatio: number = 2 / 3,
): { text: string; truncated: boolean; omitted: number } {
  const limit = Number.isNaN(max) ? 0 : Math.max(0, Math.floor(max));
  if (text.length <= limit) return { text, truncated: false, omitted: 0 };
  const total = countCodePoints(text);
  if (total <= limit) return { text, truncated: false, omitted: 0 };
  const ratio = Number.isNaN(headRatio) ? 2 / 3 : Math.min(1, Math.max(0, headRatio));
  const head = Math.min(limit, Math.round(limit * ratio));
  const tail = limit - head;
  const omitted = total - limit;
  const kept =
    text.slice(0, advance(text, head)) +
    `\n… [${omitted} characters omitted] …\n` +
    text.slice(retreat(text, tail));
  return { text: kept, truncated: true, omitted };
}
