// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { groupAttempts, isLit, outcomeOf } from './groups';
import { planReplay } from './plan';

const plan = (...a: { target: string; key_name?: string; reason?: string }[]) =>
  planReplay({ route: 'r', attempts: a as never });

describe('groupAttempts', () => {
  it('one attempt per target, numbered from 1 in try order; the keys of a target share its number', () => {
    const g = groupAttempts(
      plan(
        { target: 'a/x', key_name: 'k1' },
        { target: 'a/x', key_name: 'k2' },
        { target: 'b/y', key_name: 'k3' },
      ),
    );
    expect(g.map((a) => [a.n, a.target, a.keys])).toEqual([
      [1, 'a/x', ['k1', 'k2']],
      [2, 'b/y', ['k3']],
    ]);
  });

  it('a later step of a target without a key name adds no key', () => {
    const g = groupAttempts(plan({ target: 'a/x', key_name: 'k1' }, { target: 'a/x' }));
    expect(g.map((a) => a.keys)).toEqual([['k1']]);
  });

  it('remembers the step where each attempt starts (the replay lights one step a tick)', () => {
    const g = groupAttempts(
      plan(
        { target: 'a/x', key_name: 'k1' },
        { target: 'a/x', key_name: 'k2' },
        { target: 'b/y', key_name: 'k3' },
      ),
    );
    expect(g.map((a) => a.startStep)).toEqual([0, 2]);
  });

  it('marks only the first live attempt, not an earlier skipped one', () => {
    const g = groupAttempts(
      plan(
        { target: 'a/x', key_name: 'a', reason: 'circuit_open' },
        { target: 'b/y', key_name: 'b' },
        { target: 'c/z', key_name: 'c' },
      ),
    );
    expect(g.map((a) => [a.visual, a.first])).toEqual([
      ['skipped', false],
      ['try', true],
      ['try', false],
    ]);
    expect(g[0]?.reason).toBe('circuit_open');
    expect(g[1]).not.toHaveProperty('reason');
  });

  it('a target that is live for any key is live (a request could go there)', () => {
    const g = groupAttempts(
      plan(
        { target: 'a/x', key_name: 'k1', reason: 'no_available_key' },
        { target: 'a/x', key_name: 'k2' },
      ),
    );
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ visual: 'try', first: true });
    expect(g[0]).not.toHaveProperty('reason');
  });

  it('keeps no key name that is empty, and no attempt for an empty or malformed plan', () => {
    expect(groupAttempts(plan({ target: 'a/x' }))[0]?.keys).toEqual([]);
    expect(groupAttempts(plan())).toEqual([]);
    expect(groupAttempts(planReplay({ route: 'r', attempts: 5 } as never))).toEqual([]);
  });
});

describe('isLit', () => {
  const g = groupAttempts(
    plan({ target: 'a/x', key_name: 'k1' }, { target: 'a/x', key_name: 'k2' }, { target: 'b/y' }),
  );
  it('an attempt is lit from the tick of its first step on', () => {
    expect(g.map((a) => isLit(a, 0))).toEqual([true, false]);
    expect(g.map((a) => isLit(a, 1))).toEqual([true, false]);
    expect(g.map((a) => isLit(a, 2))).toEqual([true, true]);
  });
  it('the end of a replay lights everything', () => {
    expect(g.every((a) => isLit(a, Number.POSITIVE_INFINITY))).toBe(true);
  });
});

describe('outcomeOf', () => {
  it('no attempt at all is "empty"', () => {
    expect(outcomeOf(groupAttempts(plan()))).toEqual({ kind: 'empty' });
  });
  it('names the first live target and the attempts held back', () => {
    const g = groupAttempts(
      plan(
        { target: 'a/x', key_name: 'a', reason: 'circuit_open' },
        { target: 'b/y', key_name: 'b' },
      ),
    );
    expect(outcomeOf(g)).toEqual({ kind: 'first', target: 'b/y', held: [g[0]] });
  });
  it('a route whose every attempt is held back has no live target', () => {
    const g = groupAttempts(plan({ target: 'a/x', reason: 'all_keys_disabled' }));
    expect(outcomeOf(g)).toEqual({ kind: 'none', held: g });
  });
  it('nothing held back: held is empty', () => {
    const g = groupAttempts(plan({ target: 'a/x', key_name: 'a' }));
    expect(outcomeOf(g)).toEqual({ kind: 'first', target: 'a/x', held: [] });
  });
});
