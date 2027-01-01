// SPDX-License-Identifier: Apache-2.0
//
// The stamp on an answer: which route and target served it, how many attempts, why a fallback happened.
// It comes from the relay's response headers, so it is peer text: every field is checked against a closed
// form, and anything that does not fit is left out. The fallback reason is never kept as text: it is
// mapped to one of a fixed set, and the screen chooses its own wording for each.

import { ownValue } from './safeRead';

export type FallbackReason =
  'rate_limited' | 'timeout' | 'upstream_error' | 'unavailable' | 'other';

export interface Stamp {
  route?: string;
  target?: string;
  attempts?: number;
  fallbackReason?: FallbackReason;
  requestId?: string;
}

/** D7: the form a route name or target name must have before it is shown. */
export const NAME_PATTERN = /^[A-Za-z0-9._:/@-]{1,80}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** The relay sends `<provider>:<class>`; only the class (after the last colon) is looked at. */
function fallbackReasonOf(raw: string): FallbackReason {
  const cls = raw.slice(raw.lastIndexOf(':') + 1);
  switch (cls) {
    case 'rate_limited':
      return 'rate_limited';
    case 'timeout':
      return 'timeout';
    case 'server':
    case 'upstream_error':
      return 'upstream_error';
    case 'unavailable':
    case 'key_unavailable':
      return 'unavailable';
    default:
      return 'other';
  }
}

export function parseStamp(meta: unknown): Stamp {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return {};
  const route = ownValue(meta, 'route');
  const target = ownValue(meta, 'target');
  const attempts = ownValue(meta, 'attempts');
  const reason = ownValue(meta, 'fallbackReason');
  const requestId = ownValue(meta, 'requestId');
  return {
    ...(typeof route === 'string' && NAME_PATTERN.test(route) ? { route } : {}),
    ...(typeof target === 'string' && NAME_PATTERN.test(target) ? { target } : {}),
    ...(typeof attempts === 'number' && Number.isFinite(attempts)
      ? { attempts: Math.min(9, Math.max(1, Math.floor(attempts))) }
      : {}),
    ...(typeof reason === 'string' ? { fallbackReason: fallbackReasonOf(reason) } : {}),
    ...(typeof requestId === 'string' && REQUEST_ID_PATTERN.test(requestId) ? { requestId } : {}),
  };
}
