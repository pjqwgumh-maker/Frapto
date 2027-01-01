// SPDX-License-Identifier: Apache-2.0
//
// Checks on what goes into a conversation store (D10, D11). The store never trusts its caller: the values
// are read as own data properties only (no getter runs, nothing is inherited), every one is checked, and a
// refusal is a StoreError with a fixed message that holds none of the text. The Rust crate applies the same
// rules; the vectors in vectors/store-vectors.json pin them.

import { NAME_PATTERN } from '../chat/stamp';
import { ownValue } from '../chat/safeRead';
import { utf8Length } from '../chat/turn';
import { LIMITS, StoreError, type EntryStatus, type Stamp } from './types';

const UUID_PATTERN = /^[0-9a-f-]{36}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const STATUSES: readonly EntryStatus[] = [
  'pending',
  'complete',
  'partial',
  'stopped',
  'unknown',
  'failed',
];
const REASONS = ['rate_limited', 'timeout', 'upstream_error', 'unavailable', 'other'] as const;
const STAMP_KEYS = ['route', 'target', 'attempts', 'fallbackReason', 'requestId'];

/** C0, DEL, C1, the line and paragraph separators and the bidi controls: never allowed in a title. */
const FORBIDDEN_IN_TITLE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** What a title is trimmed of: space, no-break space, ideographic space. (Not the JS or Rust `trim` sets, which differ.) */
const isTrimmable = (c: number): boolean => c === 0x20 || c === 0xa0 || c === 0x3000;

const invalid = (): never => {
  throw new StoreError('invalid');
};

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The string with every unpaired surrogate replaced by U+FFFD (what UTF-8 encoding would do). */
export function toWellFormed(s: string): string {
  let out: string | undefined;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isHigh(c) && i + 1 < s.length && isLow(s.charCodeAt(i + 1))) {
      i++;
    } else if (isHigh(c) || isLow(c)) {
      out = (out ?? '') + s.slice(from, i) + '\ufffd';
      from = i + 1;
    }
  }
  return out === undefined ? s : out + s.slice(from);
}

/** Unicode code points in the string (an unpaired surrogate counts as one). */
export function codePointLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (isHigh(s.charCodeAt(i)) && i + 1 < s.length && isLow(s.charCodeAt(i + 1))) i++;
    n++;
  }
  return n;
}

/** The longest prefix with at most `max` code points. */
function cutToCodePoints(s: string, max: number): string {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (n === max) return s.slice(0, i);
    if (isHigh(s.charCodeAt(i)) && i + 1 < s.length && isLow(s.charCodeAt(i + 1))) i++;
    n++;
  }
  return s;
}

export function readId(v: unknown): string {
  return typeof v === 'string' && v.length === 36 && UUID_PATTERN.test(v) ? v : invalid();
}

/** A time in milliseconds (or any counter): a non-negative safe integer. */
export function readNow(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : invalid();
}

export function readRoute(v: unknown): string {
  return typeof v === 'string' && NAME_PATTERN.test(v) ? v : invalid();
}

export function readStatus(v: unknown): EntryStatus {
  return typeof v === 'string' && (STATUSES as readonly string[]).includes(v)
    ? (v as EntryStatus)
    : invalid();
}

export function readRole(v: unknown): 'user' | 'answer' {
  return v === 'user' || v === 'answer' ? v : invalid();
}

/** Well-formed, trimmed, cut to 120 code points; control characters are refused (not cleaned). Empty is allowed. */
export function normalizeTitle(v: unknown): string {
  if (typeof v !== 'string') return invalid();
  const s = toWellFormed(v);
  if (FORBIDDEN_IN_TITLE.test(s)) return invalid();
  let start = 0;
  let end = s.length;
  while (start < end && isTrimmable(s.charCodeAt(start))) start++;
  while (end > start && isTrimmable(s.charCodeAt(end - 1))) end--;
  const cut = cutToCodePoints(s.slice(start, end), LIMITS.titleChars);
  let cutEnd = cut.length;
  while (cutEnd > 0 && isTrimmable(cut.charCodeAt(cutEnd - 1))) cutEnd--;
  return cut.slice(0, cutEnd);
}

/**
 * A stamp is peer-derived data, so it is rebuilt field by field from the closed forms of chat/stamp.ts.
 * Undefined and the empty stamp both mean "no stamp" (returned as undefined); an unknown key, a wrong
 * type or an out-of-range value refuses the whole thing.
 */
export function cleanStamp(v: unknown): Stamp | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return invalid();
  let keys: Array<string | symbol>;
  try {
    keys = Reflect.ownKeys(v);
  } catch {
    return invalid();
  }
  if (keys.length === 0) return undefined;
  for (const k of keys) if (typeof k !== 'string' || !STAMP_KEYS.includes(k)) return invalid();
  const out: Stamp = {};
  const route = ownValue(v, 'route');
  const target = ownValue(v, 'target');
  const attempts = ownValue(v, 'attempts');
  const reason = ownValue(v, 'fallbackReason');
  const requestId = ownValue(v, 'requestId');
  if (keys.includes('route')) out.route = readRoute(route);
  if (keys.includes('target')) out.target = readRoute(target);
  if (keys.includes('attempts')) {
    if (
      typeof attempts !== 'number' ||
      !Number.isInteger(attempts) ||
      attempts < 1 ||
      attempts > 9
    ) {
      return invalid();
    }
    out.attempts = attempts;
  }
  if (keys.includes('fallbackReason')) {
    if (typeof reason !== 'string' || !(REASONS as readonly string[]).includes(reason))
      return invalid();
    out.fallbackReason = reason as (typeof REASONS)[number];
  }
  if (keys.includes('requestId')) {
    if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) return invalid();
    out.requestId = requestId;
  }
  return out;
}

/** A string from outside, made well-formed. Anything else is refused. */
export function readText(v: unknown): string {
  return typeof v === 'string' ? toWellFormed(v) : invalid();
}

/** D11: a user entry has at most 32,000 code points, an answer at most 262,144 UTF-8 bytes. */
export function checkTextSize(role: 'user' | 'answer', text: string): void {
  if (role === 'user') {
    if (text.length > LIMITS.inputChars && codePointLength(text) > LIMITS.inputChars) {
      throw new StoreError('too_large');
    }
  } else if (text.length * 3 > LIMITS.answerBytes && utf8Length(text) > LIMITS.answerBytes) {
    throw new StoreError('too_large');
  }
}

export function cleanText(role: 'user' | 'answer', v: unknown): string {
  const text = readText(v);
  checkTextSize(role, text);
  return text;
}
