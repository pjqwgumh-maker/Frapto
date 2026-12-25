// SPDX-License-Identifier: Apache-2.0
//
// The one way to put model, tool or file text on a screen. Sanitising and
// redaction have to run in a fixed order (sanitise first, then redact):
// the other way round, a token broken up by a zero-width character or an
// escape sequence slips past the redactor and sanitising welds it back
// together on screen. Redaction only adds the text "[redacted]", so running
// it last cannot create an escape sequence.

import { keyBlockState, partialKeyHeaderAt, REDACTED, type Redactor } from './redact.js';
import { escapeForDisplay, sanitizeForTerminal, scanForTerminal } from './terminal.js';

/** Streaming display: feed deltas as they arrive, print what `push` returns, call `flush` at the end. */
export interface DisplayStream {
  /** Text now safe to print. May be empty: the rest is held back until it can be judged. */
  push(delta: string): string;
  /** Everything still held (end of turn, abort, error). The stream can be reused afterwards. */
  flush(): string;
  /** Characters currently held back (for tests and diagnostics). */
  pending(): number;
}

export interface DisplayStreamOptions {
  /** Longest run of token-like characters held back before the front part is released. Default 4096. */
  maxHold?: number;
  /** Longest unterminated private key block held before the rest is swallowed. Default 65536. */
  maxKeyHold?: number;
}

/** What the approval screen shows for a command. */
export interface ApprovalText {
  text: string;
  hazards: number;
  nonAscii: number;
}

export interface Display {
  /** Whole text: `redact(sanitizeForTerminal(text))`. */
  render(text: string): string;
  /** Streaming form of `render`. For any chunking, the output equals `render` of the whole text. */
  stream(options?: DisplayStreamOptions): DisplayStream;
  /**
   * A command (or other text the user must judge) for the approval screen:
   * hidden and control characters shown escaped, secrets redacted.
   * `hazards` > 0 deserves a banner; `nonAscii` > 0 a homoglyph warning.
   */
  approval(text: string): ApprovalText;
}

const DEFAULT_MAX_HOLD = 4096;
const DEFAULT_MAX_KEY_HOLD = 65_536;
/** Beyond this, an unfinished escape sequence in the carry is shrunk to its opener. */
const CARRY_COMPACT_AT = 64;

/** Characters of the alphabets the token patterns use (and `%` for URL-encoded values). */
function isRunChar(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x2e || // .
    c === 0x5f || // _
    c === 0x7e || // ~
    c === 0x2b || // +
    c === 0x2f || // /
    c === 0x3d || // =
    c === 0x25 || // %
    c === 0x2d // -
  );
}

/**
 * Start of the trailing run of token-like characters, extended left over a
 * `Bearer <spaces>` prefix, and never more than `cap` characters back.
 */
function trailingRunStart(text: string, cap: number): number {
  let j = text.length;
  while (j > 0 && isRunChar(text.charCodeAt(j - 1))) j--;
  let k = j;
  while (k > 0 && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
  if (k >= 6 && text.slice(k - 6, k).toLowerCase() === 'bearer') {
    j = k - 6;
    while (j > 0 && isRunChar(text.charCodeAt(j - 1))) j--;
  }
  return Math.max(j, text.length - cap);
}

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';

/**
 * Moves a cut left until no token pattern can straddle it: not between two
 * token-like characters (a match runs through the whole run), and not in or
 * around the blank after a `Bearer` (its credential follows), and not inside
 * a closed private key block. A run longer than `cap` is allowed to be cut
 * inside.
 */
function settleCut(
  text: string,
  start: number,
  cap: number,
  keySpans: readonly (readonly [number, number])[],
): number {
  let cut = start;
  for (;;) {
    const before = cut;
    if (
      cut > 0 &&
      cut < text.length &&
      isRunChar(text.charCodeAt(cut - 1)) &&
      isRunChar(text.charCodeAt(cut))
    ) {
      let j = cut;
      while (j > 0 && isRunChar(text.charCodeAt(j - 1))) j--;
      if (cut - j <= cap) cut = j;
    }
    let k = cut;
    while (k > 0 && isBlank(text[k - 1])) k--;
    if (
      k >= 6 &&
      text.slice(k - 6, k).toLowerCase() === 'bearer' &&
      (cut > k || (cut < text.length && isBlank(text[cut])))
    ) {
      cut = k - 6;
    }
    for (const [from, to] of keySpans) if (cut > from && cut < to) cut = from;
    if (cut === before) return cut;
  }
}

/**
 * Shrinks an unfinished escape sequence that has grown long. What the
 * sanitiser will do with the sequence does not depend on its body (a body
 * holds no terminator, or it would be finished), only on the opener and on a
 * trailing ESC, so the rest can be forgotten.
 */
function compactCarry(carry: string): string {
  if (carry.length <= CARRY_COMPACT_AT) return carry;
  const c0 = carry.charCodeAt(0);
  const endsWithEsc = carry.charCodeAt(carry.length - 1) === 0x1b;
  if (c0 === 0x9b) return carry.slice(0, 1);
  if (c0 === 0x9d || c0 === 0x90 || c0 === 0x98 || c0 === 0x9e || c0 === 0x9f) {
    return carry.slice(0, 1) + (endsWithEsc ? '\x1b' : '');
  }
  if (c0 === 0x1b) {
    const c1 = carry[1];
    if (c1 === '[') return carry.slice(0, 2);
    if (c1 === ']' || c1 === 'P' || c1 === '_' || c1 === '^' || c1 === 'X') {
      return carry.slice(0, 2) + (endsWithEsc ? '\x1b' : '');
    }
    const code1 = carry.charCodeAt(1);
    if (code1 >= 0x20 && code1 <= 0x2f) return carry.slice(0, 2); // ESC + intermediates
  }
  return carry;
}

/**
 * Display of streamed text (assistant deltas, command output as it arrives).
 *
 * Whatever the chunking, the concatenated output of `push` calls and the
 * final `flush` equals `redact(sanitizeForTerminal(whole text))`. To get
 * there it holds back, between calls:
 * - an unfinished escape sequence, a CR that may start a CRLF, a high
 *   surrogate without its partner;
 * - the trailing run of token-like characters (and a `Bearer ` before it),
 *   which may be the start of a token the patterns would catch;
 * - an open private key block (BEGIN seen, END not yet) and a header that is
 *   still arriving;
 * - the longest tail that could still become a registered secret, and any
 *   registered secret that overlaps the cut.
 * Ordinary prose is therefore delayed by about one word.
 *
 * Bounds: an unterminated escape sequence is remembered as its opener only;
 * a run of token-like characters longer than `maxHold` is released in pieces
 * (a "token" that long is not a real credential; only its tail past
 * `maxHold` could show); an open key block longer than `maxKeyHold` is
 * replaced by one `[redacted]` and the rest of the stream is swallowed until
 * `flush`.
 */
export function createDisplayStream(
  redact: Redactor,
  options: DisplayStreamOptions = {},
): DisplayStream {
  const maxHold = options.maxHold ?? DEFAULT_MAX_HOLD;
  const maxKeyHold = options.maxKeyHold ?? DEFAULT_MAX_KEY_HOLD;
  let carry = ''; // raw text the sanitiser could not finish yet
  let clean = ''; // sanitised text not yet released
  let swallowing = false;

  const reset = (): void => {
    carry = '';
    clean = '';
    swallowing = false;
  };

  const release = (): string => {
    let cut = clean.length;
    const { openAt, closedEnd, spans } = keyBlockState(clean);
    if (openAt !== -1) {
      if (clean.length - openAt > maxKeyHold) {
        const head = redact(clean.slice(0, openAt));
        clean = '';
        carry = '';
        swallowing = true;
        return head + REDACTED;
      }
      cut = openAt;
    } else {
      const header = partialKeyHeaderAt(clean, closedEnd);
      if (header !== -1) cut = header;
    }
    cut = Math.min(cut, trailingRunStart(clean, maxHold));
    // Settle the cut: no token pattern or registered value may straddle it.
    for (;;) {
      const before = cut;
      cut = redact.holdFrom(clean, settleCut(clean, cut, maxHold, spans));
      if (cut === before) break;
    }
    if (cut > 0 && cut < clean.length) {
      const c = clean.charCodeAt(cut);
      if (c >= 0xdc00 && c <= 0xdfff) cut--; // do not split a surrogate pair
    }
    if (cut <= 0) return '';
    const out = redact(clean.slice(0, cut));
    clean = clean.slice(cut);
    return out;
  };

  return {
    push(delta: string): string {
      if (delta === '' || swallowing) return '';
      const raw = carry + delta;
      const { out, rest } = scanForTerminal(raw, false);
      carry = compactCarry(raw.slice(rest));
      clean += out;
      return release();
    },
    flush(): string {
      if (swallowing) {
        reset();
        return '';
      }
      const text = clean + scanForTerminal(carry, true).out;
      reset();
      return redact(text);
    },
    pending(): number {
      return carry.length + clean.length;
    },
  };
}

/**
 * The display path. Everything a person sees (transcript, tool output,
 * `-p` stdout, approval screens) goes through the returned object, so that
 * sanitising and redaction cannot be applied in the wrong order or skipped.
 */
export function createDisplay(redact: Redactor): Display {
  return {
    render: (text) => redact(sanitizeForTerminal(text)),
    stream: (options) => createDisplayStream(redact, options),
    approval(text) {
      const escaped = escapeForDisplay(text);
      // A secret hidden behind invisible characters survives escaping (the
      // escapes break it up). If the plain form holds one, show that form.
      const plain = sanitizeForTerminal(text);
      const redactedPlain = redact(plain);
      const shown = redactedPlain !== plain ? redactedPlain : redact(escaped.text);
      return { text: shown, hazards: escaped.hazards, nonAscii: escaped.nonAscii };
    },
  };
}
