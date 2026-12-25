// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { mergeConfig } from './mergeConfig';

describe('mergeConfig (three-way, by data)', () => {
  const base = { a: 1, s: { x: 1, y: 2 }, l: [1, 2] };
  it('takes each side own change', () => {
    expect(mergeConfig(base, { ...base, a: 2 }, { ...base, s: { x: 1, y: 3 } })).toEqual({
      ok: true,
      value: { a: 2, s: { x: 1, y: 3 }, l: [1, 2] },
    });
  });
  it('merges inside objects', () => {
    const r = mergeConfig(base, { ...base, s: { x: 9, y: 2 } }, { ...base, s: { x: 1, y: 8 } });
    expect(r).toEqual({ ok: true, value: { a: 1, s: { x: 9, y: 8 }, l: [1, 2] } });
  });
  it('adds and removes keys', () => {
    const noA = { s: base.s, l: base.l };
    expect(mergeConfig(base, noA, { ...base, n: 1 })).toEqual({
      ok: true,
      value: { s: base.s, l: base.l, n: 1 },
    });
  });
  it('is fine when both made the same change', () => {
    expect(mergeConfig(base, { ...base, a: 2 }, { ...base, a: 2 })).toMatchObject({ ok: true });
  });
  it('is a conflict when both changed the same value differently, or an array on both sides', () => {
    expect(mergeConfig(base, { ...base, a: 2 }, { ...base, a: 3 })).toEqual({ ok: false });
    expect(mergeConfig(base, { ...base, l: [1] }, { ...base, l: [2] })).toEqual({ ok: false });
  });
  it('is a conflict when one side removed what the other changed', () => {
    const noA = { s: base.s, l: base.l };
    expect(mergeConfig(base, noA, { ...base, a: 5 })).toEqual({ ok: false });
  });
});
