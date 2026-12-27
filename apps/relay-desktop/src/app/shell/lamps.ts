// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import type { LampState } from '@frapto/ui';

export type RackId =
  'dashboard' | 'providers' | 'routes' | 'models' | 'test' | 'logs' | 'usage' | 'settings';

const severity: Record<LampState, number> = {
  down: 6,
  invalid: 5,
  degraded: 4,
  cooling: 3,
  ok: 1,
  unknown: 0,
  disabled: 0,
};

/** The most serious of the given states; `unknown` when there is nothing to judge. */
export function worst(states: LampState[]): LampState {
  let best: LampState = 'unknown';
  for (const s of states) if (severity[s] > severity[best]) best = s;
  return best;
}

export function failureRate(logs: Pick<Schemas['RequestLog'], 'status'>[]): number {
  if (logs.length === 0) return 0;
  return logs.filter((l) => l.status >= 400).length / logs.length;
}

type HealthProvider = Schemas['HealthDeep']['providers'][number];

/**
 * A provider whose every key is cooling down reports "down", but it is waiting, not broken:
 * it is shown as paused (the half lamp) and comes back by itself. One invalid key, no keys,
 * or any status other than `down` is not that.
 */
export function onlyPaused(p: HealthProvider): boolean {
  return p.status === 'down' && p.keys.length > 0 && p.keys.every((k) => k.state === 'cooling');
}

/** One provider's lamp: its status and its worst key, with "paused" kept apart from "down". */
export function providerState(p: HealthProvider): LampState {
  if (onlyPaused(p)) return 'cooling';
  return worst([
    p.status,
    ...p.keys.filter((k) => k.state === 'invalid' || k.state === 'cooling').map((k) => k.state),
  ]);
}

export function providerLamp(h: Schemas['HealthDeep']): LampState {
  return worst(h.providers.map(providerState));
}

/** True when the providers lamp is cooling only because a provider is paused (as the dashboard says). */
export function providersPaused(h: Schemas['HealthDeep']): boolean {
  return providerLamp(h) === 'cooling' && h.providers.some(onlyPaused);
}

export function routeLamp(h: Schemas['HealthDeep']): LampState {
  const states: LampState[] = [];
  for (const r of h.routes) {
    if (r.targets.length === 0) continue;
    const open = r.targets.filter((t) => t.breaker === 'open').length;
    const half = r.targets.filter((t) => t.breaker === 'half_open').length;
    if (open === r.targets.length) states.push('down');
    else states.push(open + half > 0 ? 'degraded' : 'ok');
  }
  return worst(states);
}

/** The lamp under each rack item. Derived from server data only: no logic of its own beyond ranking. */
export function sectionLamps(i: {
  health?: Schemas['HealthDeep'] | undefined;
  logs?: Pick<Schemas['RequestLog'], 'status'>[] | undefined;
}): Record<RackId, LampState> {
  const h = i.health;
  const providers = h ? providerLamp(h) : 'unknown';
  const routes = h ? routeLamp(h) : 'unknown';
  const rate = i.logs && i.logs.length > 0 ? failureRate(i.logs) : undefined;
  return {
    dashboard: worst([providers, routes]),
    providers,
    routes,
    models: 'disabled',
    test: h ? 'ok' : 'unknown',
    logs: rate === undefined ? 'unknown' : rate === 0 ? 'ok' : rate < 0.5 ? 'degraded' : 'down',
    usage: 'disabled',
    settings: h ? (h.config.in_sync ? 'ok' : 'degraded') : 'unknown',
  };
}
