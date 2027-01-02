// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import tokensCss from './tokens.css?raw';
import { contrast, customProperty, parseCss } from './testkit';

const rules = parseCss(tokensCss);
const LIGHT = ':root';
const DARK = ":root[data-theme='dark']";
const SYSTEM = ":root:not([data-theme='light']):not([data-theme='dark'])";

// The Design plan's token table, verbatim. A change here is a change of the plan.
const PLAN = {
  '--logsheet': ['#F3F4EE', '#171C1E'],
  '--bakelite': ['#1D2326', '#E3E8E5'],
  '--ruling': ['#B7C2BC', '#38433F'],
  '--brass': ['#A67E37', '#C29A4F'],
  '--operator': ['#5B4B8A', '#B7ABE3'],
  '--lamp-ok': ['#2E956B', '#4BA882'],
  '--lamp-bad': ['#B6422D', '#D48172'],
} as const;

const get = (selector: string, name: string): string => {
  const v = customProperty(rules, selector, name);
  if (v === undefined) throw new Error(`${selector} does not define ${name}`);
  return v;
};

describe('design tokens', () => {
  it.each(Object.entries(PLAN))('%s has the plan value in light and in dark', (name, [l, d]) => {
    expect(get(LIGHT, name).toUpperCase()).toBe(l);
    expect(get(DARK, name).toUpperCase()).toBe(d);
  });

  it('the system-dark block repeats the dark block exactly', () => {
    const dark = rules.find((r) => r.selector === DARK)!;
    const media = rules.find(
      (r) => r.selector === SYSTEM && r.at[0]?.includes('prefers-color-scheme: dark'),
    );
    expect(media, 'a prefers-color-scheme block exists').toBeDefined();
    expect(media!.decls).toEqual(dark.decls);
  });

  it.each(['light', 'dark'] as const)('%s: text and marks are legible on the logsheet', (theme) => {
    const sel = theme === 'light' ? LIGHT : DARK;
    const ground = get(sel, '--logsheet');
    // Text: 4.5:1. Parts of the interface (focus ring, state lines): 3:1.
    for (const name of ['--bakelite', '--bakelite-muted', '--operator']) {
      expect(contrast(get(sel, name), ground), `${theme} ${name} as text`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
    for (const name of ['--brass', '--lamp-ok', '--lamp-bad']) {
      expect(contrast(get(sel, name), ground), `${theme} ${name} as a mark`).toBeGreaterThanOrEqual(
        3,
      );
    }
  });

  it('the ruling is a line, never text: it stays far below text contrast', () => {
    for (const sel of [LIGHT, DARK]) {
      expect(contrast(get(sel, '--ruling'), get(sel, '--logsheet'))).toBeLessThan(3);
    }
  });

  it('the shape constants follow the plan: corners at most 3px, a 104px margin column', () => {
    expect(get(LIGHT, '--radius')).toBe('3px');
    expect(get(LIGHT, '--margin-col')).toBe('104px');
    const narrow = rules.find(
      (r) => r.selector === ':root' && r.at.some((a) => a.includes('max-width')),
    );
    expect(narrow?.decls.find((d) => d.prop === '--margin-col')?.value).toBe('88px');
  });
});
