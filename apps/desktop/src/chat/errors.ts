// SPDX-License-Identifier: Apache-2.0
//
// What went wrong, as one of a few fixed codes. The screen picks its own wording for each code; nothing
// the relay or an upstream provider wrote (an error message, a target name, a fallback note) is carried
// along, because that is peer text. Errors are recognised structurally (the `name` and the own data fields
// of relay-client's error classes), like relay-client's own isContextOverflow: `instanceof` is false for an
// error made by a second copy of the package, and a getter on a hostile object must not run.

import { ownValue } from './safeRead';

export type ErrorCode =
  | 'auth'
  | 'no_route'
  | 'rate_limited'
  | 'too_large'
  | 'upstream'
  | 'unavailable'
  | 'interrupted'
  | 'timeout'
  | 'unexpected';

export interface ErrorClass {
  code: ErrorCode;
  /** True when the relay or the provider may have done (and billed) the work. Never retried automatically. */
  outcomeUnknown: boolean;
}

/** The relay's own error types (relay/internal/server: writeError, writeRouteError) that decide the code. */
const BY_TYPE = new Map<string, ErrorCode>([
  ['unauthorized', 'auth'],
  ['insufficient_scope', 'auth'],
  ['forbidden_host', 'auth'],
  ['model_not_found', 'no_route'],
  ['rate_limited', 'rate_limited'],
  ['request_too_large', 'too_large'],
  ['context_length', 'too_large'],
  ['all_targets_failed', 'unavailable'],
  ['upstream_error', 'upstream'],
  ['upstream_invalid_response', 'upstream'],
]);

function byStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'no_route';
  if (status === 429) return 'rate_limited';
  if (status === 413) return 'too_large';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 503) return 'unavailable';
  if (status >= 500 && status <= 599) return 'upstream';
  return 'unexpected';
}

/** D9: 408 (request timeout) is an unknown outcome like 504 and 502, not a plain failure. */
const UNKNOWN_STATUSES: ReadonlySet<number> = new Set([408, 502, 504]);

const UNEXPECTED: ErrorClass = { code: 'unexpected', outcomeUnknown: true };

function nameOf(e: unknown): string | undefined {
  const n = ownValue(e, 'name');
  return typeof n === 'string' ? n : undefined;
}

/** True for the AbortError that stopping a request causes (a DOMException, whose `name` is inherited). */
export function isAbortError(e: unknown): boolean {
  try {
    if (typeof DOMException !== 'undefined' && e instanceof DOMException)
      return e.name === 'AbortError';
    return nameOf(e) === 'AbortError';
  } catch {
    return false;
  }
}

/** The answer text a broken stream had received (model output: untrusted, shown only as text). */
export function partialTextOf(e: unknown): string {
  if (nameOf(e) !== 'StreamInterrupted') return '';
  const t = ownValue(e, 'partialText');
  return typeof t === 'string' ? t : '';
}

/**
 * Maps any thrown value to a code. Anything not recognised is `unexpected` and counts as an unknown outcome
 * (the request may have been sent). A caller stopping the request (AbortError) is not handled here: the
 * turn treats that as a stop, not an error.
 */
export function errorCodeOf(e: unknown): ErrorClass {
  switch (nameOf(e)) {
    case 'RelayHttpError': {
      const status = ownValue(e, 'status');
      const type = ownValue(e, 'type');
      if (typeof status !== 'number' || !Number.isInteger(status)) return UNEXPECTED;
      const code = (typeof type === 'string' ? BY_TYPE.get(type) : undefined) ?? byStatus(status);
      // 502, 504 and 408 come from a gateway or timer that gave up waiting: the relay or the provider behind
      // it may have done (and billed) the work, so the outcome is unknown and is never retried (D9).
      const unknown = ownValue(e, 'outcomeUnknown') === true || UNKNOWN_STATUSES.has(status);
      return { code, outcomeUnknown: unknown };
    }
    case 'RelayNetworkError': {
      const unknown = ownValue(e, 'outcomeUnknown');
      if (typeof unknown !== 'boolean') return UNEXPECTED;
      return unknown
        ? { code: 'interrupted', outcomeUnknown: true }
        : { code: 'unavailable', outcomeUnknown: false };
    }
    case 'StreamInterrupted': {
      const reason = ownValue(e, 'reason');
      const timedOut = reason === 'idle' || reason === 'first_byte' || reason === 'total_timeout';
      return { code: timedOut ? 'timeout' : 'interrupted', outcomeUnknown: true };
    }
    default:
      return UNEXPECTED;
  }
}
