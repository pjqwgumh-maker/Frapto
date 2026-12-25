// SPDX-License-Identifier: Apache-2.0

/** What a secret is replaced with. */
const MARK = '[redacted]';

/** Registered values shorter than this are ignored (they would mangle ordinary text). */
const MIN_SECRET_LENGTH = 4;

/*
 * Known token shapes. Every pattern is a literal prefix followed by ONE
 * quantified character class (no nesting, no alternation inside a repeat), so
 * the matcher is linear in the input. Private key blocks are not a regex: see
 * redactPrivateKeys.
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
  // HTTP bearer credentials. The scheme word is kept so logs stay readable.
  [/\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${MARK}`],
];

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /^-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;

/**
 * Replaces every PEM / PGP private key block, BEGIN through END, with one
 * mark. A block with no END (truncated tool output) is cut from BEGIN to the
 * end of the text: part of a key is still a leak. Linear: the scan for END
 * only moves forward, and an unterminated block consumes the rest.
 */
function redactPrivateKeys(text: string): string {
  if (!text.includes('PRIVATE KEY')) return text;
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
      const m = KEY_END.exec(text.slice(at, at + 80));
      if (m !== null) {
        end = at + m[0].length;
        break;
      }
      from = at + 1;
    }
    if (end === -1) return out; // unterminated: everything after BEGIN is gone
    pos = end;
    KEY_BEGIN.lastIndex = end;
  }
  return out + text.slice(pos);
}

/** The forms a registered value takes once it has passed through JSON or a URL. */
function variantsOf(value: string): string[] {
  const forms = new Set<string>();
  for (const v of [value, value.trim()]) {
    if (v.length < MIN_SECRET_LENGTH) continue;
    forms.add(v);
    forms.add(JSON.stringify(v).slice(1, -1));
    forms.add(encodeURIComponent(v));
  }
  return [...forms].filter((f) => f.length >= MIN_SECRET_LENGTH);
}

/** Replaces known values by exact match; overlapping or touching hits become one mark. */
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
    if (s <= curEnd) {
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
 * (and its JSON-escaped, URL-encoded and trimmed forms), then known token
 * shapes (`frl_` / `frk_` keys, `sk-`, `gsk_`, `AIza` keys, `Bearer`
 * credentials) and private key blocks.
 *
 * Known values go first so a registered secret is removed whole even when it
 * holds characters outside a pattern's alphabet. Values of fewer than four
 * characters are not registered. The function works on one complete string:
 * a secret split across two calls is not seen, so callers must redact the
 * whole text before it is written or shown (not each streamed fragment).
 */
export function createRedactor(secrets: readonly string[]): (text: string) => string {
  const needles = [
    ...new Set(
      secrets.filter((s): s is string => typeof s === 'string').flatMap((s) => variantsOf(s)),
    ),
  ];
  return (text: string): string => {
    let out = redactKnown(text, needles);
    out = redactPrivateKeys(out);
    for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
    return out;
  };
}
