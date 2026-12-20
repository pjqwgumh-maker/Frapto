// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import type { LampState } from '@frapto/ui';
import { worst } from '../../app/shell/lamps';

/**
 * The lamp of one key, from server fields only: switched off, cannot be resolved,
 * or the most serious state any provider sees.
 */
export function keyLamp(k: Schemas['Key']): LampState {
  if (k.disabled) return 'disabled';
  if (!k.available) return 'invalid';
  const seen = worst(k.providers.map((p) => p.state));
  return seen === 'unknown' ? 'ok' : seen;
}

/** Failure classes the server may report for one probe, ranked into a lamp. */
const cooling = new Set(['rate_limited', 'quota_exhausted']);
const rejected = new Set(['auth', 'key_unavailable', 'key_invalid', 'header_unavailable']);
export const knownClasses = [
  'auth',
  'rate_limited',
  'quota_exhausted',
  'key_unavailable',
  'key_invalid',
  'header_unavailable',
  'unreachable',
  'timeout',
  'server',
  'key_disabled',
  'skipped',
] as const;

export interface ProbeView {
  state: LampState;
  /** The failure class, when there was one. */
  cls?: string;
}

/** Shape and wording of a probe: the class of the first failure decides. */
export function probeView(r: Schemas['ProbeResult']): ProbeView {
  if (r.ok) return { state: 'ok' };
  const cls = r.class ?? r.keys.find((k) => !k.ok && k.class)?.class ?? 'unreachable';
  const state: LampState = cooling.has(cls) ? 'cooling' : rejected.has(cls) ? 'invalid' : 'down';
  return { state, cls };
}
