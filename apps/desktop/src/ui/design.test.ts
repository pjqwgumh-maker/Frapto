// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals, checked on the real stylesheets and components of src/ui (whatever files are
// there when the test runs, so a later addition is covered without editing this test).
import { describe, expect, it } from 'vitest';
import { parseCss } from './testkit';

const css = import.meta.glob('./*.css', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const sources = import.meta.glob(['./*.ts', './*.tsx', '!./*.test.*', '!./testkit.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('design refusals', () => {
  it('the stylesheets are found', () => {
    expect(Object.keys(css).sort()).toEqual(
      expect.arrayContaining(['./ledger.css', './tokens.css']),
    );
    expect(Object.keys(sources)).toEqual(
      expect.arrayContaining(['./Cord.tsx', './Entry.tsx', './Key.tsx', './Stamp.tsx']),
    );
  });

  it('no component uses box-shadow, gradient or border-radius above 6px', () => {
    for (const [file, text] of Object.entries({ ...css, ...sources })) {
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, `${file} has a box-shadow`).not.toMatch(
        /box-shadow|boxShadow|drop-shadow|text-shadow/i,
      );
      expect(code, `${file} has a gradient`).not.toMatch(/gradient\s*\(/i);
      for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi)) {
        for (const v of m[1]!.matchAll(/(-?[\d.]+)(px|rem|em|%)?/g)) {
          const px =
            v[2] === 'rem' || v[2] === 'em' ? Number(v[1]) * 16 : v[2] === '%' ? 999 : Number(v[1]);
          expect(px, `${file}: border-radius ${m[1]}`).toBeLessThanOrEqual(6);
        }
        expect(m[1], `${file}: a radius that is not a plain length`).not.toMatch(
          /var\(--(?!radius\))/,
        );
      }
      expect(code, `${file} has an inline style`).not.toMatch(/\bstyle=\{/);
    }
  });

  it('nothing is upper-cased, and there is no avatar or bubble class', () => {
    for (const [file, text] of Object.entries(css)) {
      expect(text, file).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
      expect(text, file).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    }
  });

  it('every animation is switched on by data-motion="full" and switched off again under reduced motion', () => {
    const rules = Object.values(css).flatMap((t) => parseCss(t));
    const animated = rules.filter(
      (r) =>
        !r.at.some((a) => a.startsWith('@keyframes')) &&
        r.decls.some((d) => /^animation/.test(d.prop) && !/^none\b/.test(d.value)),
    );
    expect(animated.length).toBeGreaterThan(0);
    for (const r of animated) {
      const guarded = r.selector.split(',').every((s) => s.includes("[data-motion='full']"));
      expect(guarded, `${r.selector} animates without data-motion='full'`).toBe(true);
    }
    const reduce = rules.filter((r) =>
      r.at.some((a) => a.includes('prefers-reduced-motion: reduce')),
    );
    expect(
      reduce.some((r) => r.decls.some((d) => d.prop === 'animation' && d.value.startsWith('none'))),
    ).toBe(true);
  });

  it('nothing sets a left or right alignment that depends on who wrote the text', () => {
    const rules = Object.values(css).flatMap((t) => parseCss(t));
    for (const r of rules.filter((x) => x.selector.includes('data-role'))) {
      for (const d of r.decls)
        expect(d.prop).not.toMatch(
          /margin|padding|float|text-align|justify|align-self|order|position|left|right/,
        );
    }
  });

  it('the word beside the cord is a block: its own line-height sets its lines, not the 1.7 of the page', () => {
    const rules = Object.values(css).flatMap((t) => parseCss(t));
    const word = rules.filter((r) => r.selector === '.fd-cord__word');
    expect(word.length).toBeGreaterThan(0);
    expect(word.some((r) => r.decls.some((d) => d.prop === 'display' && d.value === 'block'))).toBe(
      true,
    );
  });
});
