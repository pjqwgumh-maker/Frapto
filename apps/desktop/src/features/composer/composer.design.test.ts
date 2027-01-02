// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals for the composer, checked on its own stylesheet and sources (the ledger's are
// in src/ui/design.test.ts, the gates' in features/gate/gate.design.test.ts).
import { describe, expect, it } from 'vitest';
import { parseCss } from '../../ui/testkit';
import css from './composer.css?raw';

const sources = import.meta.glob(['./*.tsx', './*.ts', '!./*.test.*', '!./testkit.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const rules = parseCss(css);
const rulesFor = (needle: string) => rules.filter((r) => r.selector.includes(needle));
const decl = (needle: string, prop: string) =>
  rulesFor(needle)
    .flatMap((r) => r.decls)
    .filter((d) => d.prop === prop)
    .map((d) => d.value);

describe('composer design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-composer');
    expect(Object.keys(sources).sort()).toEqual(
      expect.arrayContaining([
        './Composer.tsx',
        './RoutePicker.tsx',
        './keys.ts',
        './useRoutes.ts',
      ]),
    );
  });

  it('no shadow, gradient, capitals, card, bubble or radius above the ledger one', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1], 'a radius other than the ledger one').toMatch(/^var\(--radius\)$/);
  });

  it('everything is left aligned, and nothing is animated (no typing indicator, no blinking)', () => {
    const code = strip(css);
    expect(code).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
    expect(code).not.toMatch(/\banimation\b|@keyframes|\btransition\b/i);
  });

  it('no inline style prop, and only the refusal is a live region of its own', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(/\bstyle=\{|aria-live|role="status"|role="log"/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML/);
    }
    const alerts = Object.values(sources).flatMap((t) => strip(t).match(/role="alert"/g) ?? []);
    expect(alerts).toHaveLength(1);
  });

  it('the text field is a ruled box with the ledger focus ring (2px brass), never dropped', () => {
    const ring = rulesFor('.fd-composer__field:focus-visible');
    expect(ring.length).toBeGreaterThan(0);
    const d = ring.flatMap((r) => r.decls);
    expect(d.find((x) => x.prop === 'outline')?.value).toContain(
      'var(--focus-width) solid var(--brass)',
    );
    expect(strip(css)).not.toMatch(/outline\s*:\s*(none|0)\b/);
  });

  it('the field, its key and the route line sit in the ledger grid: margin column, then one text column', () => {
    expect(css).toMatch(/grid-template-columns:\s*var\(--margin-col\)\s+minmax\(0,\s*1fr\)/);
    expect(decl('.fd-composer__field', 'max-inline-size').join(' ')).toMatch(/var\(--measure-en\)/);
    expect(css).toMatch(/max-inline-size:[^;]*var\(--measure-ja\)/);
  });

  it('long names and text never widen the page: the select may shrink and the field wraps', () => {
    expect(decl('.fd-route__select', 'min-inline-size')).toContain('0');
    expect(decl('.fd-route__select', 'max-inline-size')).toContain('100%');
    expect(decl('.fd-composer__field', 'overflow-wrap')).toContain('anywhere');
  });

  it('at a very narrow width the key goes under the field, and the field keeps a width it can be written in', () => {
    expect(decl('.fd-composer__line', 'flex-wrap')).toContain('wrap');
    expect(decl('.fd-composer__field', 'min-inline-size').join(' ')).toMatch(/min\(100%,\s*12em\)/);
  });

  it('the field grows with its text up to a height of its own, and then scrolls inside itself', () => {
    expect(decl('.fd-composer__field', 'max-block-size').length).toBeGreaterThan(0);
    expect(decl('.fd-composer__field', 'overflow-y')).toContain('auto');
    expect(decl('.fd-composer__field', 'resize')).toContain('none');
  });

  it('a select that is not available is drawn differently (dashed), not only paler', () => {
    const d = rulesFor('.fd-route__select:disabled').flatMap((r) => r.decls);
    expect(d.find((x) => x.prop === 'border-style')?.value).toBe('dashed');
  });

  it('an invalid field is marked by a heavier border, as well as by its words', () => {
    const d = rulesFor('[aria-invalid').flatMap((r) => r.decls);
    expect(d.some((x) => x.prop.startsWith('border'))).toBe(true);
  });
});
