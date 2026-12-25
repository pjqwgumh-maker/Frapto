// SPDX-License-Identifier: Apache-2.0
//
// Text that came from a model, a file or a command is untrusted. Written to a
// terminal as it is, it can retitle the window (OSC 0), rewrite the clipboard
// (OSC 52), switch screens (CSI ?1049h), paint a fake approval prompt, or use
// direction-changing and invisible characters to make a command read
// differently from what it does. Everything here is a linear scan with no
// backtracking.
//
// Do not call these functions to print text. Use display.ts (createDisplay):
// it applies sanitising and secret redaction in the one order that is safe.

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const ST_C1 = 0x9c;

/*
 * What counts as hidden. One definition, written from Unicode properties, so
 * that the quick test, the lookup tables and the astral check cannot drift
 * apart: format characters (Cf: bidi controls, zero-width characters, the
 * deprecated U+206A-F, tag characters), every default-ignorable code point
 * (variation selectors, combining grapheme joiner, soft hyphen, Khmer
 * inherent vowels, Hangul fillers ...), line and paragraph separators, plus
 * a few characters that print as blanks: Hangul fillers, Braille blank and
 * the object / annotation markers.
 */
const HIDDEN_CLASS =
  '\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Zl}\\p{Zp}\\u115f\\u1160\\u3164\\uffa0\\u2800\\ufff9-\\ufffc';
/** Added for the approval screen: look-alike spaces, private use, unassigned. */
const DISPLAY_CLASS = `${HIDDEN_CLASS}\\p{Zs}\\p{Co}\\p{Cn}`;

const HIDDEN_RE = new RegExp(`[${HIDDEN_CLASS}]`, 'u');
const DISPLAY_RE = new RegExp(`[${DISPLAY_CLASS}]`, 'u');
/** Cheap pre-check for sanitize: no match means the text is clean. */
const NEEDS_WORK = new RegExp(
  `[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\p{Cs}${HIDDEN_CLASS}]`,
  'u',
);
/** Anything besides printable ASCII, tab and newline. */
const NOT_PLAIN = /[^\u0020-\u007e\t\n]/;

/** Variation selectors 15 and 16 pick text or emoji presentation: sanitize keeps them. */
const keptBySanitize = (c: number): boolean => c === 0xfe0e || c === 0xfe0f;

let hiddenBmp: Uint8Array | null = null;
let displayBmp: Uint8Array | null = null;

/** Marks every BMP code point from U+00A0 (surrogates excluded) that `re` matches. */
function buildTable(re: RegExp): Uint8Array {
  const table = new Uint8Array(0x10000);
  const chars: string[] = [];
  for (let c = 0xa0; c < 0x10000; c++) {
    if (c < 0xd800 || c > 0xdfff) chars.push(String.fromCharCode(c));
  }
  const global = new RegExp(re.source, 'gu');
  for (const m of chars.join('').matchAll(global)) table[m[0].charCodeAt(0)] = 1;
  return table;
}

const isHiddenBmp = (c: number): boolean => {
  hiddenBmp ??= buildTable(HIDDEN_RE);
  return hiddenBmp[c] === 1 && !keptBySanitize(c);
};
const isDisplayBmp = (c: number): boolean => {
  displayBmp ??= buildTable(DISPLAY_RE);
  return displayBmp[c] === 1;
};

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** Index just after a CSI body (parameters, intermediates, one final byte) starting at `j`; -1 if the text ends first. */
function skipCsi(text: string, j: number): number {
  const n = text.length;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 0x40 && c <= 0x7e) return j + 1; // final byte
    if (c >= 0x20 && c <= 0x3f)
      j++; // parameter or intermediate byte
    else return j; // anything else cancels the sequence and is handled normally
  }
  return -1;
}

/**
 * Index just after a string sequence (OSC, DCS, APC, PM, SOS) whose body
 * starts at `j`; -1 if the text ends first. ST (ESC \ or U+009C) ends any of
 * them; BEL also ends an OSC. CAN and SUB cancel it. A bare ESC cancels it
 * and starts a new sequence.
 */
function skipString(text: string, j: number, isOsc: boolean): number {
  const n = text.length;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c === BEL && isOsc) return j + 1;
    if (c === ST_C1 || c === CAN || c === SUB) return j + 1;
    if (c === ESC) {
      if (j + 1 >= n) return -1; // the next character decides
      return text.charCodeAt(j + 1) === 0x5c ? j + 2 : j;
    }
    j++;
  }
  return -1;
}

/** Index just after the escape sequence whose ESC is at `i`; -1 if the text ends first. */
function skipEscape(text: string, i: number): number {
  const n = text.length;
  let j = i + 1;
  if (j >= n) return -1;
  const c = text.charCodeAt(j);
  if (c === 0x5b) return skipCsi(text, j + 1); // [
  if (c === 0x5d) return skipString(text, j + 1, true); // ]
  if (c === 0x50 || c === 0x5f || c === 0x5e || c === 0x58) return skipString(text, j + 1, false); // P _ ^ X
  if (c >= 0x20 && c <= 0x2f) {
    // ESC ( B, ESC # 8 ...: intermediates then one final byte
    while (j < n && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j++;
    if (j >= n) return -1;
    if (text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x7e) j++;
    return j;
  }
  if (c >= 0x30 && c <= 0x7e) return j + 1; // ESC c, ESC 7, ESC =, lone ST ...
  return j; // ESC before a control or a non-ASCII character: drop the ESC alone
}

/**
 * The sanitiser's engine. With `final` false, a construct that the end of the
 * text cuts short (an unfinished escape sequence, a trailing CR that may
 * start a CRLF, a high surrogate whose partner has not arrived) is not
 * consumed: `rest` is where it begins, and the caller prepends it to the next
 * chunk. With `final` true everything is consumed.
 */
export function scanForTerminal(text: string, final: boolean): { out: string; rest: number } {
  const n = text.length;
  let out = '';
  let run = 0; // start of the pending clean run
  let i = 0;
  const cut = (to: number, resume: number, insert = ''): void => {
    out += text.slice(run, to) + insert;
    run = resume;
    i = resume;
  };
  /** Result of a skip function: the end of the construct, or "ran off the end". */
  const finish = (end: number): number | null => (end === -1 ? (final ? n : null) : end);
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c < 0x7f) {
      i++;
    } else if (c === 0x09 || c === 0x0a) {
      i++;
    } else if (c >= 0xa0 && c < 0xd800) {
      if (isHiddenBmp(c)) cut(i, i + 1);
      else i++;
    } else if (isHigh(c)) {
      if (i + 1 >= n) {
        if (!final) return { out: out + text.slice(run, i), rest: i };
        cut(i, i + 1);
      } else if (!isLow(text.charCodeAt(i + 1))) {
        cut(i, i + 1); // lone high surrogate
      } else if (HIDDEN_RE.test(text.slice(i, i + 2))) {
        cut(i, i + 2); // tag character, musical formatting character ...
      } else {
        i += 2;
      }
    } else if (isLow(c)) {
      cut(i, i + 1); // lone low surrogate (a valid pair is consumed above)
    } else if (c === 0x0d) {
      if (i + 1 >= n) {
        if (!final) return { out: out + text.slice(run, i), rest: i };
        cut(i, i + 1, '\n');
      } else if (text.charCodeAt(i + 1) === 0x0a) {
        i += 2; // CRLF stays as it is
      } else {
        cut(i, i + 1, '\n');
      }
    } else if (
      c === ESC ||
      c === 0x9b ||
      c === 0x9d ||
      c === 0x90 ||
      c === 0x98 ||
      c === 0x9e ||
      c === 0x9f
    ) {
      let end: number;
      if (c === ESC) end = skipEscape(text, i);
      else if (c === 0x9b) end = skipCsi(text, i + 1);
      else end = skipString(text, i + 1, c === 0x9d);
      const e = finish(end);
      if (e === null) return { out: out + text.slice(run, i), rest: i };
      cut(i, e);
    } else if (c >= 0xe000) {
      if (isHiddenBmp(c))
        cut(i, i + 1); // U+FEFF, U+FFF9-FFFC ...
      else i++; // private use area and the like: plain text
    } else {
      cut(i, i + 1); // any other C0, DEL or C1 control
    }
  }
  return { out: out + text.slice(run), rest: n };
}

/**
 * Makes text safe to write to a terminal. Removes whole CSI, OSC (BEL or ST
 * terminated), DCS, APC, PM and SOS sequences, the C1 forms of the same
 * (U+009B, U+009D, U+0090 ...), every other C0 (except \n and \t), DEL and C1
 * control, and every invisible or direction-changing character (see
 * HIDDEN_CLASS: bidi controls, zero-width characters, U+206A-F, soft hyphen,
 * Hangul fillers, Braille blank, tag characters, variation selectors other
 * than U+FE0E/FE0F, U+2028/2029) and lone surrogates. A lone \r becomes \n;
 * \r\n is kept. A truncated sequence is removed, never left half-written.
 * The result never contains ESC. Spaces other than U+0020 are kept (Japanese
 * text uses U+3000); the approval screen escapes them instead.
 *
 * Zero-width joiners and non-joiners go too, so multi-part emoji (family,
 * built with ZWJ) render as their parts and Persian text loses its ZWNJ. That
 * is a deliberate trade for not letting invisible characters hide inside a
 * command, a path or a tool result. Ideographic variation selectors
 * (U+E0100-E01EF) go as well: the plain character is shown.
 *
 * This function does not look for secrets. To print text, use display.ts.
 */
export function sanitizeForTerminal(text: string): string {
  if (!NEEDS_WORK.test(text)) return text;
  return scanForTerminal(text, true).out;
}

const hex = (n: number, width: number): string => n.toString(16).padStart(width, '0');

/** What the approval screen shows for a command (or any text the user must judge). */
export interface EscapedDisplay {
  /** The text to show: verbatim when `hazards` is 0, otherwise strictly escaped. */
  text: string;
  /** Hidden, control or look-alike characters that were found and escaped. */
  hazards: number;
  /** Non-ASCII characters that were not escaped (homoglyph warning). */
  nonAscii: number;
}

/**
 * For the approval screen: shows what is there instead of removing it.
 *
 * - No hazardous character (no control, no invisible, bidi or format
 *   character, no non-ASCII space, no lone surrogate): the text is returned
 *   verbatim. Nothing is rewritten, so `printf "\x41"` reads as it is written
 *   and a `\x1b` in the display can only be literal text.
 * - Otherwise strict, JSON-like escaping: every backslash becomes `\\`, ESC
 *   becomes `\x1b`, other C0, DEL, C1 and look-alike spaces `\xNN`, BMP
 *   hidden characters `\uNNNN`, others `\u{N}`. Newline and tab stay. A `\`
 *   in the output always starts an escape, so the reading is unambiguous.
 *
 * `hazards` lets the screen print a banner ("N hidden or control characters,
 * shown escaped"); `nonAscii` supports a homoglyph warning (a Cyrillic `а`
 * cannot be told from a Latin one by escaping, only flagged).
 * The result contains nothing a terminal acts on, apart from newline and tab.
 */
export function escapeForDisplay(text: string): EscapedDisplay {
  if (!NOT_PLAIN.test(text)) return { text, hazards: 0, nonAscii: 0 };
  const n = text.length;
  let out = '';
  let run = 0;
  let hazards = 0;
  let nonAscii = 0;
  let i = 0;
  const esc = (len: number, form: string): void => {
    out += text.slice(run, i) + form;
    i += len;
    run = i;
    hazards++;
  };
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x5c) {
      out += text.slice(run, i) + '\\\\';
      i++;
      run = i;
    } else if (c >= 0x20 && c < 0x7f) {
      i++;
    } else if (c === 0x09 || c === 0x0a) {
      i++;
    } else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) {
      esc(1, `\\x${hex(c, 2)}`);
    } else if (isHigh(c)) {
      const next = text.charCodeAt(i + 1);
      if (!isLow(next)) {
        esc(1, `\\u${hex(c, 4)}`); // lone high surrogate
      } else if (DISPLAY_RE.test(text.slice(i, i + 2))) {
        esc(2, `\\u{${hex(((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000, 5)}}`);
      } else {
        nonAscii++;
        i += 2;
      }
    } else if (isLow(c)) {
      esc(1, `\\u${hex(c, 4)}`);
    } else if (isDisplayBmp(c)) {
      esc(1, c < 0x100 ? `\\x${hex(c, 2)}` : `\\u${hex(c, 4)}`);
    } else {
      nonAscii++;
      i++;
    }
  }
  if (hazards === 0) return { text, hazards: 0, nonAscii };
  return { text: out + text.slice(run), hazards, nonAscii };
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
 *
 * Redact BEFORE capping: capping first can cut a private key block in the
 * middle (BEGIN omitted, body kept) or split a secret around the marker, and
 * the redactor then no longer recognises what is left.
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
