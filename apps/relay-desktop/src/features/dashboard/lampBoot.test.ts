// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { BOOT_BUDGET_MS, BOOT_LAMP_MS, bootDelays } from './lampBoot';

describe('bootDelays', () => {
  it('lights lamps in order within 600ms', () => {
    for (const n of [1, 2, 7, 40]) {
      const d = bootDelays(n, false);
      expect(d).toHaveLength(n);
      for (let i = 1; i < n; i++) expect(d[i]).toBeGreaterThanOrEqual(d[i - 1] as number);
      expect((d.at(-1) as number) + BOOT_LAMP_MS).toBeLessThanOrEqual(BOOT_BUDGET_MS);
      expect(d[0]).toBe(0);
    }
    expect(BOOT_BUDGET_MS).toBe(600);
  });
  it('skips the animation under prefers-reduced-motion', () => {
    expect(bootDelays(5, true)).toEqual([0, 0, 0, 0, 0]);
  });
  it('is empty for no lamps', () => {
    expect(bootDelays(0, false)).toEqual([]);
  });
});
