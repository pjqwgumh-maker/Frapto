// SPDX-License-Identifier: Apache-2.0
//
// The work-ticket stylesheet (slip, patch, risk): what it must say under forced colours and reduced motion,
// read from the real file. The pixels are looked at in the browser (e2e/tests/parts.spec.ts).
import { describe, expect, it } from 'vitest';
import ticketCss from './ticket.css?raw';
import { parseCss } from './testkit';

const rules = parseCss(ticketCss);
const forced = rules.filter((r) => r.at.some((a) => a.includes('forced-colors: active')));
const SYSTEM = /\b(Canvas|CanvasText|ButtonText|ButtonFace|Highlight|GrayText|LinkText)\b/;

const forcedFor = (needle: string) => forced.filter((r) => r.selector.includes(needle));

describe('ticket.css under forced colours', () => {
  it('has a forced-colors block that uses system colours only', () => {
    expect(forced.length).toBeGreaterThan(5);
    for (const r of forced)
      for (const d of r.decls) {
        if (/color|background|border|outline|stroke|fill/.test(d.prop)) {
          if (
            /^(none|transparent|currentcolor|\d|solid|dashed|dotted|double|inherit)/i.test(d.value)
          )
            continue;
          expect(d.value, `${r.selector} { ${d.prop} }`).toMatch(SYSTEM);
          expect(d.value, `${r.selector} { ${d.prop} }`).not.toMatch(/#|rgb|var\(--/);
        }
      }
  });

  it('a band, a slip and a risk keep a border or an outline that does not depend on a background', () => {
    for (const needle of [".fd-patch__row[data-kind='add']", ".fd-patch__row[data-kind='del']"]) {
      const r = forcedFor(needle);
      expect(r.length, needle).toBeGreaterThan(0);
      expect(
        r.some((x) => x.decls.some((d) => /^border/.test(d.prop))),
        `${needle} has a border`,
      ).toBe(true);
    }
    expect(forcedFor('.fd-slip').some((x) => x.decls.some((d) => /^border/.test(d.prop)))).toBe(
      true,
    );
    expect(forcedFor('.fd-risk').length).toBeGreaterThan(0);
    expect(forcedFor('.fd-slip__perf').length).toBeGreaterThan(0);
  });

  it('the add band and the delete band differ in their border style, not only in colour', () => {
    const style = (kind: string) =>
      rules
        .filter((r) => r.at.length === 0 && r.selector === `.fd-patch__row[data-kind='${kind}']`)
        .flatMap((r) => r.decls)
        .filter((d) => /^border-inline-start(-style)?$/.test(d.prop))
        .map((d) => d.value)
        .join(' ');
    expect(style('add')).toMatch(/solid/);
    expect(style('del')).toMatch(/dashed/);
    expect(style('del')).not.toMatch(/solid/);
  });

  it('forced-color-adjust is not switched off anywhere (the system colours must win)', () => {
    expect(ticketCss).not.toMatch(/forced-color-adjust\s*:\s*none/);
  });

  it('the keyboard focus of the buttons and of the scrolling block is an outline', () => {
    const focus = rules.filter((r) => r.selector.includes(':focus-visible'));
    expect(focus.some((r) => r.selector.includes('.fd-slip__btn'))).toBe(true);
    expect(focus.some((r) => r.selector.includes('.fd-patch__scroll'))).toBe(true);
    for (const r of focus) expect(r.decls.some((d) => d.prop === 'outline')).toBe(true);
  });
});

describe('ticket.css motion', () => {
  it('the slip moves in exactly one place, only when it is switched on, and is still under reduced motion', () => {
    const animated = rules.filter(
      (r) =>
        !r.at.some((a) => a.startsWith('@keyframes')) &&
        r.decls.some((d) => /^animation/.test(d.prop) && !/^none\b/.test(d.value)),
    );
    expect(animated.length).toBeGreaterThan(0);
    for (const r of animated) {
      expect(r.selector, r.selector).toContain("[data-motion='full']");
      expect(r.selector, r.selector).toContain("[data-moved='true']");
      expect(r.selector, r.selector).toMatch(/\.fd-slip/);
    }
    const reduce = rules.filter((r) =>
      r.at.some((a) => a.includes('prefers-reduced-motion: reduce')),
    );
    expect(
      reduce.some((r) => r.decls.some((d) => d.prop === 'animation' && d.value.startsWith('none'))),
    ).toBe(true);
    expect(ticketCss).not.toMatch(/\btransition\s*:/);
  });
});

describe('ticket.css layout', () => {
  it('a long line scrolls inside the patch, not the page', () => {
    const scroll = rules.filter((r) => r.selector === '.fd-patch__scroll').flatMap((r) => r.decls);
    expect(scroll.find((d) => d.prop === 'overflow-x')?.value).toBe('auto');
    expect(scroll.find((d) => d.prop === 'max-inline-size')?.value).toBe('100%');
    const text = rules.filter((r) => r.selector === '.fd-patch__row').flatMap((r) => r.decls);
    expect(text.find((d) => d.prop === 'white-space')?.value).toBe('pre');
  });

  it('nothing in the slip sets a width a narrow window cannot shrink', () => {
    for (const r of rules.filter((x) => /fd-(slip|patch|risk)/.test(x.selector)))
      for (const d of r.decls)
        if (/^(inline-size|width|min-inline-size|min-width)$/.test(d.prop))
          expect(d.value, `${r.selector} ${d.prop}`).not.toMatch(/^([3-9]\d\d|\d{4,})px$/);
  });
});

const parts = import.meta.glob(['./Risk.tsx', './Patch.tsx', './Slip.tsx', './Cord.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('the parts put text on the page as text', () => {
  it('none of them can parse, run or link what they are given', () => {
    expect(Object.keys(parts).sort()).toEqual([
      './Cord.tsx',
      './Patch.tsx',
      './Risk.tsx',
      './Slip.tsx',
    ]);
    const banned =
      /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|srcdoc|document\.write|\beval\s*\(|new\s+Function|\bhref\s*=|\bsrc\s*=|createElement\s*\(\s*['"`](script|a|img|iframe)/;
    for (const [file, text] of Object.entries(parts)) {
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(banned);
    }
  });
});
