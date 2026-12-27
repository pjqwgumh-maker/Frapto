// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import { failureRate, onlyPaused, providerLamp, providersPaused, sectionLamps } from './lamps';

type Health = Schemas['HealthDeep'];
const health = (o: Partial<Health> = {}): Health =>
  ({
    status: 'ok',
    version: 'x',
    targets: {},
    keys: {},
    started_at: '2026-12-20T00:00:00Z',
    uptime_seconds: 1,
    mode: 'daemon',
    config: { etag: 'a', active_etag: 'a', in_sync: true },
    providers: [],
    routes: [],
    jobs: { unfinished: 0 },
    events: { subscribers: 1 },
    ...o,
  }) as Health;

const provider = (
  status: 'ok' | 'degraded' | 'down',
  keyStates: ('ok' | 'cooling' | 'invalid' | 'disabled')[] = [],
) => ({
  id: 'p',
  type: 'openai',
  category: 'chat',
  status,
  keys: keyStates.map((state, i) => ({
    id: `key_${i}`,
    name: `k${i}`,
    scheme: 'keychain' as const,
    state,
    failures: 0,
    disabled: state === 'disabled',
  })),
});

const target = (breaker: 'closed' | 'open' | 'half_open') => ({
  target: 'p/m',
  breaker,
  breaker_failures: 0,
  keys_available: 1,
  keys_total: 1,
});

describe('sectionLamps', () => {
  it('with no data every section is unknown; models and usage are disabled frames', () => {
    const l = sectionLamps({});
    expect(l).toMatchObject({
      dashboard: 'unknown',
      providers: 'unknown',
      routes: 'unknown',
      test: 'unknown',
      logs: 'unknown',
      settings: 'unknown',
      models: 'disabled',
      usage: 'disabled',
    });
  });

  it('providers show the worst provider or key state', () => {
    expect(
      sectionLamps({ health: health({ providers: [provider('ok', ['ok'])] }) }).providers,
    ).toBe('ok');
    expect(
      sectionLamps({ health: health({ providers: [provider('ok', ['cooling'])] }) }).providers,
    ).toBe('cooling');
    expect(
      sectionLamps({ health: health({ providers: [provider('ok', ['invalid'])] }) }).providers,
    ).toBe('invalid');
    expect(
      sectionLamps({ health: health({ providers: [provider('degraded'), provider('ok')] }) })
        .providers,
    ).toBe('degraded');
    expect(
      sectionLamps({
        health: health({ providers: [provider('down'), provider('ok', ['invalid'])] }),
      }).providers,
    ).toBe('down');
    expect(sectionLamps({ health: health() }).providers).toBe('unknown'); // no providers yet
  });

  it('routes: open breakers degrade, all open is down', () => {
    const r = (ts: ReturnType<typeof target>[]) => ({
      name: 'main',
      category: 'chat',
      targets: ts,
    });
    expect(sectionLamps({ health: health({ routes: [r([target('closed')])] }) }).routes).toBe('ok');
    expect(
      sectionLamps({ health: health({ routes: [r([target('closed'), target('open')])] }) }).routes,
    ).toBe('degraded');
    expect(sectionLamps({ health: health({ routes: [r([target('half_open')])] }) }).routes).toBe(
      'degraded',
    );
    expect(
      sectionLamps({ health: health({ routes: [r([target('open'), target('open')])] }) }).routes,
    ).toBe('down');
  });

  it('settings follow config in_sync, test follows reachability, dashboard is the worst of providers and routes', () => {
    const bad = health({
      config: { etag: 'a', active_etag: 'b', in_sync: false },
      providers: [provider('degraded')],
    });
    const l = sectionLamps({ health: bad });
    expect(l.settings).toBe('degraded');
    expect(l.test).toBe('ok');
    expect(l.dashboard).toBe('degraded');
  });

  it('logs follow the recent failure rate', () => {
    const logs = (codes: number[]) =>
      codes.map((status) => ({ status })) as Schemas['RequestLog'][];
    expect(failureRate(logs([200, 200, 500, 200]))).toBe(0.25);
    expect(sectionLamps({ logs: logs([]) }).logs).toBe('unknown');
    expect(sectionLamps({ logs: logs([200, 200]) }).logs).toBe('ok');
    expect(sectionLamps({ logs: logs([200, 200, 500]) }).logs).toBe('degraded');
    expect(sectionLamps({ logs: logs([500, 502, 200]) }).logs).toBe('down');
  });
});

describe('paused providers (one rule for the rack and the dashboard)', () => {
  it('a down provider whose keys are all cooling is paused, and the rack lamp is the half lamp', () => {
    const h = health({ providers: [provider('down', ['cooling', 'cooling'])] });
    expect(onlyPaused(h.providers[0]!)).toBe(true);
    expect(providerLamp(h)).toBe('cooling');
    expect(providersPaused(h)).toBe(true);
    expect(sectionLamps({ health: h }).providers).toBe('cooling');
  });

  it('one cooling and one invalid key is not paused: the rejected key still shows', () => {
    const p = provider('down', ['cooling', 'invalid']);
    expect(onlyPaused(p)).toBe(false);
    expect(providerLamp(health({ providers: [p] }))).toBe('down');
  });

  it('only a down provider can be paused', () => {
    expect(onlyPaused(provider('degraded', ['cooling']))).toBe(false);
    expect(onlyPaused(provider('ok', ['cooling']))).toBe(false);
  });

  it('a provider with no keys is not paused', () => {
    expect(onlyPaused(provider('down', []))).toBe(false);
    expect(providersPaused(health({ providers: [provider('down', [])] }))).toBe(false);
  });

  it('a cooling key on a healthy provider is cooling, but not "paused"', () => {
    const h = health({ providers: [provider('ok', ['cooling', 'ok'])] });
    expect(providerLamp(h)).toBe('cooling');
    expect(providersPaused(h)).toBe(false);
  });
});
