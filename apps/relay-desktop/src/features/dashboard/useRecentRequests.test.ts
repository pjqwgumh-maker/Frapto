// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { log } from './testkit';
import { mergeRecent, tickKind, TICK_CAP } from './useRecentRequests';

const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 9, 0, n)).toISOString();

describe('tickKind', () => {
  const served = { attempts: [{ seq: 1, target: 'a', key_name: 'k', duration_ms: 1 }] };
  const twice = {
    attempts: [
      { seq: 1, target: 'a', key_name: 'k', duration_ms: 1, class: 'rate_limited' },
      { seq: 2, target: 'b', key_name: 'k', duration_ms: 1 },
    ],
  };
  it.each([
    ['200 served by the first target', log('a', { ...served, status: 200 }), 'ok'],
    ['200 after two attempts', log('b', { ...twice, status: 200 }), 'fallback'],
    ['503', log('c', { status: 503, class: 'all_targets_failed', ...twice }), 'failed'],
    ['client canceled (499)', log('d', { status: 499, class: 'client_canceled' }), 'failed'],
    ['200 without attempts', log('e', { attempts: [] }), 'ok'],
  ] as const)('%s', (_n, r, want) => {
    expect(tickKind(r)).toBe(want);
  });
});

describe('mergeRecent', () => {
  it('puts the newest first and drops duplicates by id', () => {
    const a = log('a', { received_at: at(1) });
    const b = log('b', { received_at: at(2) });
    expect(mergeRecent([a], b).map((r) => r.id)).toEqual(['b', 'a']);
    expect(mergeRecent([b, a], a).map((r) => r.id)).toEqual(['b', 'a']);
  });
  it('a re-delivered old event does not move or duplicate anything', () => {
    const a = log('a', { received_at: at(1) });
    const b = log('b', { received_at: at(2) });
    const c = log('c', { received_at: at(3) });
    const list = [c, b, a];
    expect(mergeRecent(list, a).map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });
  it('keeps at most TICK_CAP and drops the oldest', () => {
    let list: ReturnType<typeof log>[] = [];
    for (let i = 0; i < TICK_CAP + 5; i++)
      list = mergeRecent(list, log(`r${i}`, { received_at: at(i) }));
    expect(list).toHaveLength(TICK_CAP);
    expect(list[0]?.id).toBe(`r${TICK_CAP + 4}`);
    expect(list.at(-1)?.id).toBe('r5');
  });
  it('does not mutate its input', () => {
    const list = [log('a')];
    mergeRecent(list, log('b', { received_at: '2027-01-01T00:00:00Z' }));
    expect(list).toHaveLength(1);
  });
});
