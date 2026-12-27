// SPDX-License-Identifier: Apache-2.0

/** What a secret is replaced with. */
export const REDACTED = '[redacted]';
const MARK = REDACTED;

/** Registered values shorter than this are ignored (they would mangle ordinary text). */
const MIN_SECRET_LENGTH = 4;
/** Base64 and hex forms are registered only for values at least this long. */
const MIN_ENCODED_SOURCE_LENGTH = 8;

/** A secret as a string, or an object that reveals one (the `Secret` class of `@frapto/api-client`). */
export type SecretLike = string | { reveal(): string };

/** The function `createRedactor` returns. */
export interface Redactor {
  (text: string): string;
  /**
   * Registers one more secret (a rotated token). Strings and Secret-likes
   * only: anything else throws a TypeError. Values under four characters are
   * ignored.
   */
  add(secret: SecretLike): void;
  /**
   * For streaming display. Given `text` and a proposed cut `p`, returns the
   * largest `p2 <= p` such that no registered value (or an encoded form of
   * one) overlaps `p2` or could still be completed across the end of `text`.
   */
  holdFrom(text: string, p: number): number;
}

/*
 * Known token shapes. Every pattern is a literal prefix followed by ONE
 * quantified character class (no nesting, no alternation inside a repeat), so
 * the matcher is linear in the input. Private key blocks are not a regex: see
 * scanKeys.
 */
const PATTERNS: readonly (readonly [RegExp, string])[] = [
  // Relay tokens and keys: "frl_" + base62; keys may also carry "-" and "_".
  [/fr[lk]_[A-Za-z0-9_-]{20,}/g, MARK],
  // OpenAI / Anthropic style keys. Not preceded by a letter or digit, so
  // "task-..." or "risk-..." are left alone.
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g, MARK],
  // Groq.
  [/(?<![A-Za-z0-9])gsk_[A-Za-z0-9_-]{16,}/g, MARK],
  // Google API keys (39 characters in practice; 20 or more in total is enough here).
  [/(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{16,}/g, MARK],
  // GitHub tokens, AWS access key ids, Slack tokens, JSON web tokens.
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g, MARK],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, MARK],
  [/(?<![A-Za-z0-9])A[KS]IA[0-9A-Z]{16}(?![A-Za-z0-9])/g, MARK],
  [/(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g, MARK],
  // HTTP bearer credentials. The scheme word is kept so logs stay readable.
  [/\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${MARK}`],
];

const isB64Url = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;

function runEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && isB64Url(text.charCodeAt(i))) i++;
  return i;
}

/**
 * Masks JSON web tokens (`eyJ…` . `eyJ…` . signature, each part base64url, at least
 * eight characters after the `eyJ` of the first two and eight in the signature) wherever
 * they start: after `-`, `_`, a letter or a digit as well, because whoever controls the
 * text before the token must not be able to hide it. Not a regex: with `-` and `_`
 * inside the alphabet a regex retries every start in a long run (quadratic). Here a run
 * is walked once, and every start inside it shares the run's end, so a failure skips
 * the whole run.
 */
function maskJwts(text: string): string {
  let at = text.indexOf('eyJ');
  if (at === -1) return text;
  let out = '';
  let pos = 0;
  while (at !== -1) {
    const e1 = runEnd(text, at);
    let end = -1;
    if (e1 - at >= 11 && text[e1] === '.' && text.startsWith('eyJ', e1 + 1)) {
      const e2 = runEnd(text, e1 + 1);
      if (e2 - (e1 + 1) >= 11 && text[e2] === '.') {
        const e3 = runEnd(text, e2 + 1);
        if (e3 - (e2 + 1) >= 8) end = e3;
      }
    }
    if (end === -1) {
      at = text.indexOf('eyJ', e1);
      continue;
    }
    out += text.slice(pos, at) + MARK;
    pos = end;
    at = text.indexOf('eyJ', end);
  }
  return out + text.slice(pos);
}

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,200}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /^-----END [A-Z0-9 ]{0,200}PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END_WINDOW = 300;

/**
 * Replaces every PEM / PGP private key block, BEGIN through END, with one
 * mark. A block with no END (truncated tool output) is cut from BEGIN to the
 * end of the text: part of a key is still a leak, and `openAt` says where it
 * began (-1 when every block is closed). Linear: the scan for END only moves
 * forward, and an unterminated block consumes the rest.
 */
function scanKeys(text: string): {
  out: string;
  openAt: number;
  closedEnd: number;
  spans: [number, number][];
} {
  const spans: [number, number][] = [];
  if (!text.includes('PRIVATE KEY')) return { out: text, openAt: -1, closedEnd: 0, spans };
  let out = '';
  let pos = 0;
  KEY_BEGIN.lastIndex = 0;
  for (;;) {
    const begin = KEY_BEGIN.exec(text);
    if (begin === null) break;
    out += text.slice(pos, begin.index) + MARK;
    let from = begin.index + begin[0].length;
    let end = -1;
    for (;;) {
      const at = text.indexOf('-----END ', from);
      if (at === -1) break;
      const m = KEY_END.exec(text.slice(at, at + KEY_END_WINDOW));
      if (m !== null) {
        end = at + m[0].length;
        break;
      }
      from = at + 1;
    }
    if (end === -1) return { out, openAt: begin.index, closedEnd: pos, spans }; // unterminated: everything after BEGIN is gone
    spans.push([begin.index, end]);
    pos = end;
    KEY_BEGIN.lastIndex = end;
  }
  return { out: out + text.slice(pos), openAt: -1, closedEnd: pos, spans };
}

/**
 * Where private key blocks stand in `text`: `openAt` is the BEGIN of a block
 * that has no END yet (-1 if none), `closedEnd` is the end of the last closed
 * block (0 if none) and `spans` lists the closed blocks.
 */
export function keyBlockState(text: string): {
  openAt: number;
  closedEnd: number;
  spans: readonly (readonly [number, number])[];
} {
  const { openAt, closedEnd, spans } = scanKeys(text);
  return { openAt, closedEnd, spans };
}

const HEADER_CHARS = /^[-A-Z0-9 ]$/;

/**
 * Index where a private key header that may still be arriving begins (the
 * text ends in `-----BEGIN PRIV`, or in a bare `-----`), looking only at
 * text from `from` on; -1 if there is none.
 */
export function partialKeyHeaderAt(text: string, from: number): number {
  let start = text.length;
  while (
    start > from &&
    text.length - start < KEY_END_WINDOW &&
    HEADER_CHARS.test(text[start - 1]!)
  )
    start--;
  if (start === text.length) return -1;
  const dashes = text.indexOf('-----', start);
  return dashes === -1 ? -1 : dashes;
}

/** Throws unless `s` is a string or a Secret-like; the message never contains the value. */
function revealSecret(s: unknown): string {
  if (typeof s === 'string') return s;
  if (
    typeof s === 'object' &&
    s !== null &&
    typeof (s as { reveal?: unknown }).reveal === 'function'
  ) {
    const v: unknown = (s as { reveal(): unknown }).reveal();
    if (typeof v === 'string') return v;
    throw new TypeError('createRedactor: reveal() must return a string');
  }
  throw new TypeError(
    `createRedactor: a secret must be a string or an object with reveal(), got ${typeof s}`,
  );
}

const utf8 = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Standard base64 with padding, from bytes (no Buffer: this file is part of the browser entry). */
function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Base64 (standard and URL-safe) forms of `bytes` that survive being embedded at any alignment. */
function base64Forms(bytes: Uint8Array): string[] {
  const forms: string[] = [];
  const skipStart = [0, 2, 3]; // leading characters that depend on the bytes before
  for (let offset = 0; offset < 3; offset++) {
    const padded = new Uint8Array(offset + bytes.length); // `offset` zero bytes, then `bytes`
    padded.set(bytes, offset);
    const encoded = toBase64(padded).replace(/=+$/, '');
    const trailingPartial = (offset + bytes.length) % 3 !== 0; // last character depends on the bytes after
    const body = encoded.slice(skipStart[offset], trailingPartial ? encoded.length - 1 : undefined);
    if (body.length >= MIN_ENCODED_SOURCE_LENGTH) {
      forms.push(body, body.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return forms;
}

/** The forms a registered value takes once it has passed through JSON, a URL, base64, hex or CRLF line ends. */
function variantsOf(value: string): string[] {
  const forms = new Set<string>();
  const bases = new Set([value, value.trim()]);
  for (const b of [...bases]) if (b.includes('\n')) bases.add(b.replace(/\r?\n/g, '\r\n'));
  for (const v of bases) {
    if (v.length < MIN_SECRET_LENGTH) continue;
    forms.add(v);
    forms.add(JSON.stringify(v).slice(1, -1));
    const uri = encodeURIComponent(v);
    forms.add(uri);
    forms.add(uri.replace(/%20/g, '+'));
    if (v.length >= MIN_ENCODED_SOURCE_LENGTH) {
      const bytes = utf8.encode(v);
      const hex = toHex(bytes);
      forms.add(hex);
      forms.add(hex.toUpperCase());
      for (const f of base64Forms(bytes)) forms.add(f);
    }
  }
  // A form that is part of the mark, or contains it, would make redaction non-idempotent.
  return [...forms].filter(
    (f) => f.length >= MIN_SECRET_LENGTH && !MARK.includes(f) && !f.includes(MARK),
  );
}

/** Replaces known values by exact match; overlapping hits become one mark, touching hits keep their own. */
function redactKnown(text: string, needles: readonly string[]): string {
  const spans: [number, number][] = [];
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at === -1) break;
      spans.push([at, at + needle.length]);
      from = at + needle.length;
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let pos = 0;
  let curStart = spans[0]![0];
  let curEnd = spans[0]![1];
  const flush = (): void => {
    out += text.slice(pos, curStart) + MARK;
    pos = curEnd;
  };
  for (let i = 1; i < spans.length; i++) {
    const [s, e] = spans[i]!;
    if (s < curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      flush();
      curStart = s;
      curEnd = e;
    }
  }
  flush();
  return out + text.slice(pos);
}

/**
 * Builds a function that masks secrets in a string: every registered value
 * (and its JSON-escaped, URL-encoded, base64, hex, trimmed and CRLF forms),
 * then known token shapes (`frl_` / `frk_` keys, `sk-`, `gsk_`, `AIza`,
 * GitHub, AWS, Slack, JWT, `Bearer` credentials) and private key blocks.
 *
 * `secrets` holds strings or Secret-likes (`{ reveal(): string }`, the
 * `Secret` class of `@frapto/api-client`); anything else throws a TypeError
 * (a mistake there must not become a silent leak). Values of fewer than four
 * characters are ignored. Later secrets (a rotated token) go in with `add()`.
 *
 * Known values go first so a registered secret is removed whole even when it
 * holds characters outside a pattern's alphabet.
 *
 * Order of use. To DISPLAY text, sanitise first and redact second
 * (display.ts does this): redacting first lets a token broken up by a
 * zero-width character or an escape sequence through, and sanitising then
 * welds it back together. Text that is only stored or sent to the model
 * needs `redact` alone. Redact before `capText`, never after.
 *
 * The function works on one complete string. A secret split across two calls
 * is not seen: for streamed text use `createDisplayStream` (display.ts).
 */
export function createRedactor(secrets: readonly SecretLike[]): Redactor {
  const needles = new Set<string>();
  const add = (secret: SecretLike): void => {
    for (const v of variantsOf(revealSecret(secret))) needles.add(v);
  };
  for (const s of secrets) add(s);

  const redact = (text: string): string => {
    let out = redactKnown(text, [...needles]);
    out = scanKeys(out).out;
    for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
    return maskJwts(out);
  };

  const holdFrom = (text: string, proposed: number): number => {
    let p = Math.min(proposed, text.length);
    // 1. The longest suffix of `text` that is a proper prefix of a needle may still be completed.
    for (const needle of needles) {
      const max = Math.min(needle.length - 1, text.length);
      for (let k = max; k > 0 && text.length - k < p; k--) {
        if (text.endsWith(needle.slice(0, k))) {
          p = text.length - k;
          break;
        }
      }
    }
    // 2. A whole needle that straddles the cut must stay together (overlaps pull each other in).
    for (let moved = true; moved;) {
      moved = false;
      for (const needle of needles) {
        for (
          let at = text.indexOf(needle, Math.max(0, p - needle.length + 1));
          at !== -1 && at < p;
        ) {
          if (at + needle.length > p) {
            p = at;
            moved = true;
            break;
          }
          at = text.indexOf(needle, at + 1);
        }
      }
    }
    // Never cut a surrogate pair.
    if (p > 0 && p < text.length) {
      const c = text.charCodeAt(p);
      if (c >= 0xdc00 && c <= 0xdfff) p--;
    }
    return p;
  };

  return Object.assign(redact, { add, holdFrom });
}
