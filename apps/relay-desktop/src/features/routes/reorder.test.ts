// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { reorder, sortIds, targetsEqual } from './reorder';

describe('reorder', () => {
  it.each([
    ['first to last', [1, 2, 3, 4], 0, 3, [2, 3, 4, 1]],
    ['last to first', [1, 2, 3, 4], 3, 0, [4, 1, 2, 3]],
    ['same position', [1, 2, 3], 1, 1, [1, 2, 3]],
    ['one step down', [1, 2, 3], 0, 1, [2, 1, 3]],
    ['from out of range', [1, 2, 3], 5, 0, [1, 2, 3]],
    ['to out of range', [1, 2, 3], 0, 3, [1, 2, 3]],
    ['negative', [1, 2, 3], -1, 1, [1, 2, 3]],
    ['one item', [1], 0, 0, [1]],
    ['two items', [1, 2], 0, 1, [2, 1]],
    ['empty', [], 0, 0, []],
  ])('%s', (_n, items, from, to, want) => {
    expect(reorder(items, from, to)).toEqual(want);
  });

  it('does not mutate the input', () => {
    const a = [1, 2, 3];
    const out = reorder(a, 0, 2);
    expect(a).toEqual([1, 2, 3]);
    expect(out).not.toBe(a);
  });
});

describe('targetsEqual', () => {
  it('compares order, ids and caps', () => {
    expect(
      targetsEqual([{ model: 'a/1' }, { model: 'b/2' }], [{ model: 'a/1' }, { model: 'b/2' }]),
    ).toBe(true);
    expect(
      targetsEqual([{ model: 'a/1' }, { model: 'b/2' }], [{ model: 'b/2' }, { model: 'a/1' }]),
    ).toBe(false);
    expect(targetsEqual([{ model: 'a/1' }], [{ model: 'a/1', max_daily_usd: 2 }])).toBe(false);
    expect(targetsEqual([{ model: 'a/1' }], [])).toBe(false);
    expect(targetsEqual([{ provider: 'p' }], [{ model: 'p' }])).toBe(false);
  });
});

describe('sortIds', () => {
  it('is stable across moves and tells duplicates apart', () => {
    const ids = sortIds([{ model: 'a/1' }, { model: 'b/2' }, { model: 'a/1' }]);
    expect(ids).toEqual(['a/1', 'b/2', 'a/1#2']);
    expect(new Set(ids).size).toBe(3);
  });
});
