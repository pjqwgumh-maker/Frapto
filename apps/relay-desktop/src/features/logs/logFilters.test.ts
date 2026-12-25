// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  applyFilters,
  attemptSummary,
  LOG_MAX,
  LOG_PAGE,
  mergeLogs,
  noFilters,
  type LogFilters,
} from './logFilters';
import { log, many } from './testkit';

const rows = [
  log('req_a1', { route: 'main', target: 'groq/llama-3.3-70b' }),
  log('req_b2', {
    route: 'main',
    target: 'gemini/flash',
    status: 503,
    class: 'all_targets_failed',
  }),
  log('req_c3', { route: 'cheap', target: 'groq/gemma' }),
  log('req_d4', { route: 'cheap', target: 'gemini/flash', status: 429 }),
];
const f = (o: Partial<LogFilters>): LogFilters => ({ ...noFilters, ...o });
const ids = (r: { id: string }[]) => r.map((x) => x.id);

describe('applyFilters', () => {
  it.each([
    ['empty filter keeps everything', f({}), ['req_a1', 'req_b2', 'req_c3', 'req_d4']],
    ['route is an exact match', f({ route: 'main' }), ['req_a1', 'req_b2']],
    ['a route that is only a prefix matches nothing', f({ route: 'mai' }), []],
    ['errors only keeps status >= 400', f({ errors: true }), ['req_b2', 'req_d4']],
    ['search matches part of the target', f({ query: 'GEMINI' }), ['req_b2', 'req_d4']],
    ['search matches part of the route', f({ query: 'chea' }), ['req_c3', 'req_d4']],
    ['search matches part of the id', f({ query: 'c3' }), ['req_c3']],
    ['filters combine', f({ route: 'cheap', errors: true, query: 'flash' }), ['req_d4']],
    ['blank search is no search', f({ query: '   ' }), ['req_a1', 'req_b2', 'req_c3', 'req_d4']],
  ])('%s', (_n, filters, want) => {
    expect(ids(applyFilters(rows, filters))).toEqual(want);
  });

  it('does not search the client or attempt text (only route, target and id)', () => {
    expect(applyFilters([log('x', { client: 'zzz-client' })], f({ query: 'zzz' }))).toEqual([]);
  });

  it('caps at LOG_MAX', () => {
    const big = many(LOG_MAX + 50);
    expect(applyFilters(big, noFilters)).toHaveLength(LOG_MAX);
    expect(applyFilters(big, noFilters)[0]?.id).toBe(big[0]?.id);
  });
});

describe('mergeLogs', () => {
  it('puts the newest first, drops duplicates and never grows past the cap', () => {
    const a = many(3); // r3 r2 r1
    const newer = log('zz9', { received_at: '2026-12-20T10:00:00Z' });
    expect(ids(mergeLogs(a, newer))).toEqual(['zz9', 'r3', 'r2', 'r1']);
    expect(mergeLogs(a, a[1] as (typeof a)[number])).toHaveLength(3);
    const full = many(LOG_MAX);
    const next = mergeLogs(full, newer);
    expect(next).toHaveLength(LOG_MAX);
    expect(next[0]?.id).toBe('zz9');
    expect(next.some((r) => r.id === 'r1')).toBe(false); // the oldest went
  });
  it('does not change its input', () => {
    const a = many(2);
    const copy = [...a];
    mergeLogs(a, log('z', { received_at: '2027-01-01T00:00:00Z' }));
    expect(a).toEqual(copy);
  });
});

describe('attemptSummary', () => {
  it('joins attempts as "target class → target ok"', () => {
    const r = log('s', {
      attempts: [
        { seq: 1, target: 'bad/m', key_name: 'k', class: 'rate_limited', duration_ms: 5 },
        { seq: 2, target: 'good/m', key_name: 'k', duration_ms: 9 },
      ],
    });
    expect(attemptSummary(r)).toBe('bad/m rate_limited → good/m ok');
  });
  it('does not call the attempt of a failed request ok', () => {
    const r = log('c', {
      status: 499,
      class: 'client_canceled',
      attempts: [{ seq: 1, target: 'a', key_name: 'k', duration_ms: 1 }],
    });
    expect(attemptSummary(r)).toBe('a client_canceled');
  });
  it('orders by seq and is empty without attempts', () => {
    const r = log('s', {
      attempts: [
        { seq: 2, target: 'b', key_name: 'k', duration_ms: 1 },
        { seq: 1, target: 'a', key_name: 'k', class: 'auth', duration_ms: 1 },
      ],
    });
    expect(attemptSummary(r)).toBe('a auth → b ok');
    expect(attemptSummary(log('e', { attempts: [] }))).toBe('');
  });
});

it('pages by 100', () => {
  expect(LOG_PAGE).toBe(100);
});
