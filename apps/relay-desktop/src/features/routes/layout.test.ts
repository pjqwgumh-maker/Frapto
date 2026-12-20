// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import {
  buildLinks,
  computeCords,
  jackOrder,
  jackStatusOf,
  providerOf,
  warningKey,
  routeWarnings,
  targetId,
  targetWarnings,
  type Anchor,
} from './layout';

type Route = Schemas['Route'];
const route = (name: string, ...models: string[]): Route => ({
  name,
  targets: models.map((model) => ({ model })),
});

describe('targetId', () => {
  it('uses the model, or the provider for tools routes', () => {
    expect(targetId({ model: 'groq/m' })).toBe('groq/m');
    expect(targetId({ provider: 'tavily' })).toBe('tavily');
    expect(targetId({})).toBe('');
  });
});

describe('buildLinks', () => {
  it('orders are 1-based and contiguous per route', () => {
    const links = buildLinks([route('a', 'x/1', 'y/2', 'z/3'), route('b', 'y/2', 'x/1')]);
    expect(links.filter((l) => l.inlet === 'a').map((l) => l.order)).toEqual([1, 2, 3]);
    expect(links.filter((l) => l.inlet === 'b').map((l) => l.order)).toEqual([1, 2]);
    expect(links.find((l) => l.inlet === 'b' && l.order === 1)?.jack).toBe('y/2');
  });

  it('handles zero targets and duplicate targets', () => {
    expect(buildLinks([route('empty')])).toEqual([]);
    const links = buildLinks([route('d', 'x/1', 'x/1')]);
    expect(links).toEqual([
      { inlet: 'd', jack: 'x/1', order: 1 },
      { inlet: 'd', jack: 'x/1', order: 2 },
    ]);
  });
});

describe('jackOrder', () => {
  it('lists the selected route first, then targets only other routes use, once each', () => {
    const rs = [route('a', 'x/1', 'y/2'), route('b', 'z/3', 'y/2'), route('c', 'w/4')];
    expect(jackOrder(rs, 'b')).toEqual({ own: ['z/3', 'y/2'], others: ['x/1', 'w/4'] });
    expect(jackOrder(rs, 'zzz')).toEqual({ own: [], others: ['x/1', 'y/2', 'z/3', 'w/4'] });
  });

  it('collapses duplicates inside the selected route', () => {
    expect(jackOrder([route('d', 'x/1', 'y/2', 'x/1')], 'd').own).toEqual(['x/1', 'y/2']);
  });
});

describe('computeCords', () => {
  const inlets: Anchor[] = [
    { id: 'a', x: 0, y: 10 },
    { id: 'b', x: 0, y: 90 },
  ];
  const jacks: Anchor[] = [
    { id: 'x/1', x: 300, y: 20 },
    { id: 'y/2', x: 300, y: 70 },
  ];
  const links = [
    { inlet: 'a', jack: 'x/1', order: 1 },
    { inlet: 'a', jack: 'y/2', order: 2 },
    { inlet: 'b', jack: 'y/2', order: 1 },
  ];

  it('yields one cord per link in order', () => {
    const cords = computeCords(inlets, jacks, links);
    expect(cords.map((c) => c.id)).toEqual(['a#1', 'a#2', 'b#1']);
    expect(cords.map((c) => c.order)).toEqual([1, 2, 1]);
    for (const c of cords) expect(c.d).toMatch(/^M[\d. -]+ C/);
    expect(cords[0]?.d.startsWith('M0 10 ')).toBe(true);
    expect(cords[0]?.d.endsWith('300 20')).toBe(true);
  });

  it('puts the label on the flat run-in, one gap before the jack, level with it', () => {
    const [c] = computeCords(inlets, jacks, links);
    expect(c?.labelAt.x).toBe(270);
    expect(c?.labelAt.y).toBe(20);
    expect(c?.labelAt.x).toBeGreaterThan(150);
    expect(c?.labelAt.x).toBeLessThan(300);
    expect(c?.labelAt.y).toBeGreaterThanOrEqual(10);
    expect(c?.labelAt.y).toBeLessThanOrEqual(20);
  });

  it('skips links whose anchors are not measured yet and handles no links', () => {
    expect(computeCords([], jacks, links)).toEqual([]);
    expect(computeCords(inlets, [], links)).toEqual([]);
    expect(computeCords(inlets, jacks, [])).toEqual([]);
  });

  it('gives a duplicate target two cords with distinct ids', () => {
    const cords = computeCords(inlets, jacks, buildLinks([route('a', 'x/1', 'x/1')]));
    expect(new Set(cords.map((c) => c.id)).size).toBe(2);
  });

  it('is deterministic for equal inputs', () => {
    expect(computeCords(inlets, jacks, links)).toEqual(computeCords(inlets, jacks, links));
  });
});

describe('providerOf', () => {
  it('is the part before the slash, or the whole id for a provider-only target', () => {
    expect(providerOf('groq/llama')).toBe('groq');
    expect(providerOf('tavily')).toBe('tavily');
    expect(providerOf('a/b/c')).toBe('a');
  });
});

describe('jackStatusOf', () => {
  const th = (over: Partial<Schemas['TargetHealth']>): Schemas['TargetHealth'] => ({
    target: 'x/1',
    breaker: 'closed',
    breaker_failures: 0,
    keys_available: 1,
    keys_total: 1,
    ...over,
  });
  const key = (state: Schemas['KeyState']): Schemas['KeyHealth'] =>
    ({
      id: state,
      name: state,
      scheme: 'keychain',
      state,
      failures: 0,
      disabled: state === 'disabled',
    }) as Schemas['KeyHealth'];
  const none = th({ keys_available: 0, keys_total: 2 });
  const table: [
    string,
    Schemas['TargetHealth'] | undefined,
    Schemas['KeyHealth'][] | undefined,
    string,
    string,
  ][] = [
    ['closed with a usable key', th({}), undefined, 'ok', 'ok'],
    ['open breaker', th({ breaker: 'open' }), undefined, 'cooling', 'breaker'],
    ['half-open breaker', th({ breaker: 'half_open' }), undefined, 'cooling', 'breaker'],
    ['no key attached at all', th({ keys_available: 0, keys_total: 0 }), [], 'degraded', 'noKey'],
    [
      'open breaker beats unusable keys',
      th({ breaker: 'open', keys_available: 0 }),
      [key('invalid')],
      'cooling',
      'breaker',
    ],
    ['every key turned off', none, [key('disabled'), key('disabled')], 'disabled', 'allDisabled'],
    ['every key rejected', none, [key('invalid'), key('invalid')], 'invalid', 'allInvalid'],
    ['every key cooling down', none, [key('cooling'), key('cooling')], 'cooling', 'allCooling'],
    ['mixed reasons', none, [key('cooling'), key('invalid')], 'degraded', 'noUsable'],
    ['unusable, provider keys unknown', none, undefined, 'degraded', 'noUsable'],
    ['no health entry', undefined, undefined, 'unknown', 'unknown'],
  ];
  it.each(table)('maps %s', (_n, input, keys, state, reason) => {
    expect(jackStatusOf(input, keys)).toEqual({ state, reason });
  });
});

describe('warnings', () => {
  const rs = [route('a', 'x/1', 'y/2'), route('b', 'x/1')];
  const problems: Schemas['Problem'][] = [
    {
      path: 'routes[0].targets[1].max_daily_usd',
      message: 'cap not enforced',
      severity: 'warning',
    },
    { path: 'routes[1].name', message: 'odd name', severity: 'warning' },
    { path: 'providers[0].id', message: 'unrelated', severity: 'warning' },
    { path: 'routes[0].targets[9].max_daily_usd', message: 'out of range', severity: 'warning' },
    { message: 'no path' },
  ];
  it('keys target warnings by route name and target index, not by target id', () => {
    const w = targetWarnings(rs, problems);
    expect(w.get(warningKey('a', 1))).toEqual(['cap not enforced']);
    // the same target in another route carries nothing
    expect(w.get(warningKey('b', 0))).toBeUndefined();
    expect(w.size).toBe(1);
  });
  it('attaches route-level warnings to the route', () => {
    expect(routeWarnings(rs, problems).get('b')).toEqual(['odd name']);
    expect(routeWarnings(rs, problems).get('a')).toBeUndefined();
  });
});
