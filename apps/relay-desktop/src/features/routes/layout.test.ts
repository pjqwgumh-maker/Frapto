// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import {
  buildLinks,
  computeCords,
  jackOrder,
  jackStateOf,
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

describe('jackStateOf', () => {
  const th = (over: Partial<Schemas['TargetHealth']>): Schemas['TargetHealth'] => ({
    target: 'x/1',
    breaker: 'closed',
    breaker_failures: 0,
    keys_available: 1,
    keys_total: 1,
    ...over,
  });
  const table: [string, Schemas['TargetHealth'] | undefined, string][] = [
    ['closed with a key', th({}), 'ok'],
    ['open breaker', th({ breaker: 'open' }), 'cooling'],
    ['half-open breaker', th({ breaker: 'half_open' }), 'cooling'],
    ['no keys at all', th({ keys_available: 0, keys_total: 0 }), 'down'],
    ['keys exist but none usable', th({ keys_available: 0, keys_total: 2 }), 'disabled'],
    ['open breaker beats unusable keys', th({ breaker: 'open', keys_available: 0 }), 'cooling'],
    ['no health entry', undefined, 'unknown'],
  ];
  it.each(table)('maps %s', (_n, input, expected) => {
    expect(jackStateOf(input)).toBe(expected);
  });
});

describe('warnings', () => {
  const rs = [route('a', 'x/1', 'y/2'), route('b', 'z/3')];
  const problems: Schemas['Problem'][] = [
    {
      path: 'routes[0].targets[1].max_daily_usd',
      message: 'cap not enforced',
      severity: 'warning',
    },
    { path: 'routes[1].name', message: 'odd name', severity: 'warning' },
    { path: 'providers[0].id', message: 'unrelated', severity: 'warning' },
    { message: 'no path' },
  ];
  it('attaches target warnings by route and target index', () => {
    expect(targetWarnings(rs, problems).get('y/2')).toEqual(['cap not enforced']);
    expect(targetWarnings(rs, problems).get('x/1')).toBeUndefined();
  });
  it('attaches route-level warnings to the route', () => {
    expect(routeWarnings(rs, problems).get('b')).toEqual(['odd name']);
    expect(routeWarnings(rs, problems).get('a')).toBeUndefined();
  });
});
