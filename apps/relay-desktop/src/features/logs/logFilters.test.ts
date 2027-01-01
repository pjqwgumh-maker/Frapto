// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  applyFilters,
  attemptSummary,
  countsByOutcome,
  isFiltered,
  LOG_MAX,
  LOG_PAGE,
  noFilters,
  outcomeOf,
  type LogFilters,
  type Outcome,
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

const att = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    target: `t${i + 1}/m`,
    key_name: 'k',
    duration_ms: 3,
  }));
const shaped = (id: string, status: number, attempts: number, over = {}) =>
  log(id, { status, attempts: att(attempts), ...over });

describe('applyFilters: failed means status 400 and up', () => {
  it('counts 400 as failed and 399 as not', () => {
    const rows = [log('a', { status: 399 }), log('b', { status: 400 }), log('c', { status: 500 })];
    expect(applyFilters(rows, { ...noFilters, errors: true }).map((r) => r.id)).toEqual(['b', 'c']);
  });
});

describe('outcomeOf', () => {
  it.each([
    [200, 1, 'ok'],
    [200, 0, 'ok'],
    [204, 1, 'ok'],
    [200, 2, 'fallback'],
    [200, 4, 'fallback'],
    [399, 2, 'fallback'],
    [400, 1, 'failed'],
    [429, 3, 'failed'],
    [499, 1, 'failed'],
    [503, 0, 'failed'],
    [503, 5, 'failed'],
  ] as [number, number, Exclude<Outcome, 'all'>][])(
    'status %i with %i attempt(s) is %s',
    (status, attempts, want) => {
      expect(outcomeOf(shaped('x', status, attempts))).toBe(want);
    },
  );
});

describe('applyFilters: outcome', () => {
  const mix = [
    shaped('ok1', 200, 1),
    shaped('fb1', 200, 2),
    shaped('bad1', 502, 3),
    shaped('ok2', 200, 1),
    shaped('fb2', 200, 3),
    shaped('bad2', 400, 1),
  ];
  it.each([
    ['all', ['ok1', 'fb1', 'bad1', 'ok2', 'fb2', 'bad2']],
    ['ok', ['ok1', 'ok2']],
    ['fallback', ['fb1', 'fb2']],
    ['failed', ['bad1', 'bad2']],
  ] as [Outcome, string[]][])('outcome %s', (outcome, want) => {
    expect(ids(applyFilters(mix, f({ outcome })))).toEqual(want);
  });

  it('combines with route and search', () => {
    const rs = [
      shaped('a', 200, 2, { route: 'main', target: 'gemini/flash' }),
      shaped('b', 200, 2, { route: 'cheap', target: 'gemini/flash' }),
      shaped('c', 200, 2, { route: 'main', target: 'groq/llama' }),
      shaped('d', 500, 2, { route: 'main', target: 'gemini/flash' }),
    ];
    expect(
      ids(applyFilters(rs, f({ route: 'main', outcome: 'fallback', query: 'gemini' }))),
    ).toEqual(['a']);
  });

  it('a failed-only read and a "served" outcome together match nothing', () => {
    expect(applyFilters(mix, f({ errors: true, outcome: 'ok' }))).toEqual([]);
  });

  it('still stops at LOG_MAX', () => {
    const big = many(LOG_MAX + 50, () => ({ status: 200, attempts: att(2) }));
    expect(applyFilters(big, f({ outcome: 'fallback' }))).toHaveLength(LOG_MAX);
  });
});

describe('applyFilters: target', () => {
  const rs = [
    shaped('a', 200, 1, { target: 'groq/llama-3.3-70b' }),
    shaped('b', 200, 1, { target: 'groq/llama-3.3-70b-versatile' }),
    shaped('c', 200, 1, { target: 'Groq/llama-3.3-70b' }),
    shaped('d', 503, 2, { target: '' }),
  ];
  it('is an exact match: no prefix, no other case', () => {
    expect(ids(applyFilters(rs, f({ target: 'groq/llama-3.3-70b' })))).toEqual(['a']);
    expect(ids(applyFilters(rs, f({ target: 'groq/llama' })))).toEqual([]);
    expect(ids(applyFilters(rs, f({ target: 'Groq/llama-3.3-70b' })))).toEqual(['c']);
  });
  it('empty means every target, including requests that reached none', () => {
    expect(ids(applyFilters(rs, f({ target: '' })))).toEqual(['a', 'b', 'c', 'd']);
  });
  it('combines with outcome', () => {
    expect(ids(applyFilters(rs, f({ target: 'groq/llama-3.3-70b', outcome: 'failed' })))).toEqual(
      [],
    );
  });
});

describe('isFiltered and noFilters', () => {
  it('starts with every outcome and every target', () => {
    expect(noFilters.outcome).toBe('all');
    expect(noFilters.target).toBe('');
    expect(isFiltered(noFilters)).toBe(false);
  });
  it.each([
    [f({ outcome: 'failed' })],
    [f({ target: 'a/b' })],
    [f({ route: 'main' })],
    [f({ errors: true })],
    [f({ query: 'x' })],
  ])('%j counts as filtered', (filters) => {
    expect(isFiltered(filters)).toBe(true);
  });
  it('a blank search alone is not a filter', () => {
    expect(isFiltered(f({ query: '  ' }))).toBe(false);
  });
});

describe('countsByOutcome', () => {
  it('counts each outcome', () => {
    const rs = [
      shaped('1', 200, 1),
      shaped('2', 200, 2),
      shaped('3', 500, 1),
      shaped('4', 200, 1),
      shaped('5', 429, 4),
    ];
    expect(countsByOutcome(rs)).toEqual({ ok: 2, fallback: 1, failed: 2 });
  });
  it('is all zeros for nothing', () => {
    expect(countsByOutcome([])).toEqual({ ok: 0, fallback: 0, failed: 0 });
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
