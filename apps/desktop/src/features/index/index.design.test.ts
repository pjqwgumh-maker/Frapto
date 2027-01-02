// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals for the conversation index, checked on its own stylesheet and sources (the
// ledger's are in src/ui/design.test.ts, the gates' in features/gate/gate.design.test.ts).
import { describe, expect, it } from 'vitest';
import { parseCss } from '../../ui/testkit';
import css from './conversations.css?raw';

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

describe('conversation index design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-index');
    expect(Object.keys(sources).sort()).toEqual(
      expect.arrayContaining([
        './ConversationIndex.tsx',
        './groupByDay.ts',
        './useConversations.ts',
      ]),
    );
  });

  it('no shadow, gradient, capitals, card, bubble or radius above 6px', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1], 'a radius other than the ledger one').toMatch(/^var\(--radius\)$/);
  });

  it('everything is left aligned, and nothing is animated (the list never moves on its own)', () => {
    const code = strip(css);
    expect(code).not.toMatch(/text-align\s*:\s*(center|right|end)/i);
    expect(code).not.toMatch(/\banimation\b|@keyframes|\btransition\b/i);
  });

  it('no inline style and no live region of its own (the announcer speaks for the list)', () => {
    for (const [file, text] of Object.entries(sources))
      expect(strip(text), file).not.toMatch(/\bstyle=\{|aria-live|role="(status|alert|log)"/);
  });

  it('the current conversation is a brass tick of its own, not a filled row', () => {
    expect(decl('.fd-index__tick', 'background')).toEqual(['var(--brass)', 'CanvasText']); // normal, forced colours
    const width = decl('.fd-index__tick', 'inline-size')[0] ?? '';
    expect(Number.parseFloat(width)).toBeGreaterThan(0);
    expect(Number.parseFloat(width)).toBeLessThanOrEqual(4);
    // No rule that fills the row when it is current.
    for (const r of rules.filter((r) => /aria-current|data-current/.test(r.selector)))
      expect(
        r.decls.filter((d) => /^background/.test(d.prop)),
        r.selector,
      ).toEqual([]);
    // Bolder too, so it is not only a line and a colour.
    expect(
      decl('[aria-current', 'font-weight').concat(decl('[data-current', 'font-weight')),
    ).toContain('600');
  });

  it('the focus ring is the ledger brass, 2px, drawn inside the list so the scroll area does not cut it', () => {
    const ring = rulesFor('.fd-index__open:focus-visible');
    expect(ring.length).toBeGreaterThan(0);
    const d = ring.flatMap((r) => r.decls);
    expect(d.find((x) => x.prop === 'outline')?.value).toContain(
      'var(--focus-width) solid var(--brass)',
    );
    expect(
      Number.parseFloat(d.find((x) => x.prop === 'outline-offset')?.value ?? '0'),
    ).toBeLessThan(0);
  });

  it('the row actions appear on hover, on focus inside the row and on the current row, and are hidden otherwise', () => {
    expect(decl('.fd-index__actions', 'visibility')).toContain('hidden');
    const shown = rules.filter((r) =>
      r.decls.some((d) => d.prop === 'visibility' && d.value === 'visible'),
    );
    const selectors = shown.map((r) => r.selector).join(' ');
    expect(selectors).toContain(':hover');
    expect(selectors).toContain(':focus-within');
    expect(selectors).toMatch(/aria-current|data-current/);
  });

  it('long and hostile titles wrap inside the column (no horizontal scroll) and are cut at two lines', () => {
    expect(decl('.fd-index__title', 'overflow-wrap')).toContain('anywhere');
    expect(decl('.fd-index__title', '-webkit-line-clamp')).toContain('2');
    expect(
      decl('.fd-index__open', 'min-inline-size').concat(decl('.fd-index__open', 'min-width')),
    ).toContain('0');
    expect(decl('.fd-index__list', 'overflow-y')).toContain('auto');
  });

  it('names and times of the rows use the interface fonts; only the time is Mono', () => {
    expect(strip(css)).not.toMatch(/font-family\s*:\s*(?!var\(--font-(ui|mono)\))/i);
  });

  it('the panel of a narrow window is a plain block under the heading, capped in height, not an overlay', () => {
    const narrow = rules.filter((r) => r.at.some((a) => /max-width:\s*900px/.test(a)));
    expect(narrow.length).toBeGreaterThan(0);
    const all = strip(css);
    expect(all).not.toMatch(/position\s*:\s*(fixed|absolute)[^}]*fd-index__panel/);
    expect(
      narrow.flatMap((r) => r.decls).some((d) => /max-block-size|max-height/.test(d.prop)),
    ).toBe(true);
  });

  it('the open conversation keeps its tick in forced colours: a system colour, not a background the mode removes', () => {
    const forced = rules.filter(
      (r) =>
        r.selector.includes('.fd-index__tick') && r.at.some((a) => a.includes('forced-colors')),
    );
    expect(forced.length).toBeGreaterThan(0);
    const d = forced.flatMap((r) => r.decls);
    const bg = d.find((x) => x.prop === 'background' || x.prop === 'background-color');
    expect(bg?.value).toMatch(/^(CanvasText|Highlight|LinkText|ButtonText)$/);
    expect(d.find((x) => x.prop === 'forced-color-adjust')?.value).toBe('none');
  });
});
