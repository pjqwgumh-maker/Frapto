// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { defaultContextSettings } from './settings.js';

describe('defaultContextSettings', () => {
  it('derives every default from the window (spec 7.4: trigger at 80%)', () => {
    const s = defaultContextSettings();
    expect(s.windowTokens).toBe(128_000);
    expect(s.triggerRatio).toBe(0.8);
    expect(s.hardRatio).toBe(0.95);
    expect(s.keepRecentTokens).toBe(32_000);
    expect(s.summaryMaxTokens).toBe(2_000);
    expect(s.summarizerInputTokens).toBe(64_000);
    expect(s.summarizerRoute).toBeUndefined();
    expect(s.summarizerTimeoutMs).toBe(120_000);
    expect(s.minGrowthTokens).toBe(12_800);
    expect(s.maxAutoPerTurn).toBe(3);
    expect(s.autoCompact).toBe(true);
    const small = defaultContextSettings({ windowTokens: 10_000 });
    expect(small.keepRecentTokens).toBe(2_500);
    expect(small.summarizerInputTokens).toBe(5_000);
    expect(small.minGrowthTokens).toBe(1_000);
  });

  it('keeps explicit values and treats an empty route as the session route', () => {
    const s = defaultContextSettings({
      windowTokens: 50_000,
      keepRecentTokens: 7_000,
      summarizerRoute: '',
      autoCompact: false,
    });
    expect(s.keepRecentTokens).toBe(7_000);
    expect(s.summarizerRoute).toBeUndefined();
    expect(s.autoCompact).toBe(false);
    expect(defaultContextSettings({ summarizerRoute: 'cheap' }).summarizerRoute).toBe('cheap');
  });

  it('refuses nonsense and names only the key', () => {
    for (const [k, v] of [
      ['windowTokens', 0],
      ['windowTokens', Number.NaN],
      ['windowTokens', 1e12],
      ['triggerRatio', 0.2],
      ['triggerRatio', 0.99],
      ['hardRatio', 1.5],
      ['summaryMaxTokens', -1],
      ['summarizerTimeoutMs', 0],
      ['maxAutoPerTurn', -1],
    ] as const) {
      expect(() => defaultContextSettings({ [k]: v }), `${k}=${v}`).toThrow(new RegExp(k));
    }
    // settings whose parts cannot fit together: a compaction could never get under 60% of the window
    expect(() => defaultContextSettings({ keepRecentTokens: 127_999 })).toThrow(/keepRecentTokens/);
    expect(() =>
      defaultContextSettings({ keepRecentTokens: 70_000, summaryMaxTokens: 10_000 }),
    ).toThrow(/summaryMaxTokens/);
    expect(() => defaultContextSettings({ summaryMaxTokens: 128_000 })).toThrow(/summaryMaxTokens/);
    expect(() => defaultContextSettings({ summarizerInputTokens: 1e12 })).toThrow(
      /summarizerInputTokens/,
    );
    expect(() =>
      defaultContextSettings({ windowTokens: 10_000, summarizerInputTokens: 10_001 }),
    ).toThrow(/summarizerInputTokens/);
    // ... and the largest combination that can still work is accepted
    expect(
      defaultContextSettings({ keepRecentTokens: 70_000, summaryMaxTokens: 6_000 })
        .keepRecentTokens,
    ).toBe(70_000);
    // the trigger must stay below the hard limit
    expect(() => defaultContextSettings({ triggerRatio: 0.9, hardRatio: 0.85 })).toThrow(
      /triggerRatio/,
    );
  });

  it('reads own properties only: an inherited option is not an option', () => {
    const inherited = Object.create({
      windowTokens: 5,
      autoCompact: false,
      summarizerRoute: 'evil',
    });
    const s = defaultContextSettings(inherited);
    expect(s.windowTokens).toBe(128_000);
    expect(s.autoCompact).toBe(true);
    expect(s.summarizerRoute).toBeUndefined();
    const viaProto = { ['__proto__']: { windowTokens: 5 } } as unknown as object; // an object literal sets the prototype
    expect(defaultContextSettings(viaProto).windowTokens).toBe(128_000);
    expect(defaultContextSettings(null as never).windowTokens).toBe(128_000);
    // an own option still wins
    expect(
      defaultContextSettings(Object.assign(inherited, { windowTokens: 9_000 })).windowTokens,
    ).toBe(9_000);
  });
});
