// SPDX-License-Identifier: Apache-2.0
import type { RelayEvent, Schemas } from '@frapto/api-client';
import type { LampState } from '@frapto/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useConnection } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import { qk } from '../../app/queries/keys';
import { providerLamp } from '../../app/shell/lamps';

type HealthDeep = Schemas['HealthDeep'];
type KeyStateChanged = Extract<RelayEvent, { type: 'key.state_changed' }>['data'];

/** The most serious state among providers and their keys; `unknown` with nothing to judge. */
export function worstProviderState(h: HealthDeep): LampState {
  return providerLamp(h);
}

export interface BreakerSummary {
  total: number;
  open: number;
  halfOpen: number;
  state: LampState;
}

export function breakerSummary(h: HealthDeep): BreakerSummary {
  const targets = h.routes.flatMap((r) => r.targets);
  const open = targets.filter((t) => t.breaker === 'open').length;
  const halfOpen = targets.filter((t) => t.breaker === 'half_open').length;
  const total = targets.length;
  const state: LampState =
    total === 0 ? 'unknown' : open === total ? 'down' : open + halfOpen > 0 ? 'degraded' : 'ok';
  return { total, open, halfOpen, state };
}

/** One key's new state, applied to a cached health report. Everything else is left as it was. */
export function applyKeyState(h: HealthDeep, e: KeyStateChanged): HealthDeep {
  return {
    ...h,
    providers: h.providers.map((p) =>
      p.id !== e.provider_id
        ? p
        : {
            ...p,
            keys: p.keys.map((k) => {
              if (k.id !== e.key_id) return k;
              const next: Schemas['KeyHealth'] = {
                ...k,
                state: e.to,
                disabled: e.to === 'disabled',
              };
              if (e.to === 'cooling' && e.until) next.until = e.until;
              else delete next.until;
              if (e.last_error_class) next.last_error_class = e.last_error_class;
              return next;
            }),
          },
    ),
  };
}

/**
 * Deep health, with a key's new state written into the cache the moment its
 * `key.state_changed` arrives. The event provider refetches right after for the
 * authoritative numbers (failure counts), so this never disagrees for long.
 */
export function useHealth() {
  const { subscribe } = useConnection();
  const qc = useQueryClient();
  useEffect(
    () =>
      subscribe({
        onEvent(e) {
          if (e.type !== 'key.state_changed') return;
          qc.setQueryData<HealthDeep>(qk.healthDeep, (h) => (h ? applyKeyState(h, e.data) : h));
        },
      }),
    [subscribe, qc],
  );
  return useHealthDeep();
}
