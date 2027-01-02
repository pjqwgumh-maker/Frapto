// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals for the transcript, and the rules for untrusted text, checked on its own
// stylesheet and sources (the primitives' are in src/ui/design.test.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCss } from '../../ui/testkit';
import css from './ledger.css?raw';

const sources = import.meta.glob(['./*.tsx', './*.ts', '!./*.test.*', '!./testkit.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const rules = parseCss(css);
const decls = (needle: string, prop: string) =>
  rules
    .filter((r) => r.selector.split(',').some((s) => s.trim() === needle))
    .flatMap((r) => r.decls)
    .filter((d) => d.prop === prop)
    .map((d) => d.value);

describe('ledger design refusals', () => {
  it('finds its stylesheet and its sources', () => {
    expect(css).toContain('.fd-ledger');
    expect(Object.keys(sources).sort()).toEqual(
      expect.arrayContaining([
        './AnswerText.tsx',
        './Elapsed.tsx',
        './Ledger.tsx',
        './miniMarkdown.ts',
        './safeText.ts',
      ]),
    );
  });

  it('the scrolling ledger is the containing block of the screen-reader-only spans inside it', () => {
    // Without it they belong to the page: they escape the ledger's clipping and make the window scroll.
    expect(decls('.fd-ledger', 'position')).toEqual(['relative']);
  });

  it('no shadow, gradient, capitals, card, bubble or radius above 3px', () => {
    const code = strip(css);
    expect(code).not.toMatch(/box-shadow|drop-shadow|text-shadow/i);
    expect(code).not.toMatch(/gradient\s*\(/i);
    expect(code).not.toMatch(/text-transform\s*:\s*(uppercase|capitalize)/i);
    expect(code).not.toMatch(/\.(avatar|bubble|chip|badge|card)\b/i);
    for (const m of code.matchAll(/border-radius\s*:\s*([^;}]+)/gi))
      expect(m[1], 'a radius other than the ledger one').toMatch(/^var\(--radius\)$/);
  });

  it('everything is left aligned, and nothing here moves', () => {
    const code = strip(css);
    expect(code).not.toMatch(/text-align\s*:\s*(center|right|end|justify)/i);
    expect(code).not.toMatch(/\banimation\b|@keyframes|\btransition\b|(?<![-\w])scroll-behavior/i);
  });

  it("no rule here colours model text: its ink is the answer body's, and nothing is painted behind it", () => {
    for (const sel of [
      '.fd-para',
      '.fd-list',
      '.fd-list > li',
      '.fd-inline-code',
      '.fd-codeblock',
      '.fd-codeblock > code',
      '.fd-plain',
    ]) {
      expect(decls(sel, 'color'), `${sel} colour`).toEqual([]);
      expect(decls(sel, 'background'), `${sel} background`).toEqual([]);
      expect(decls(sel, 'background-color'), `${sel} background`).toEqual([]);
    }
    expect(code(css)).not.toContain('--operator');
    // The app's own words are not the model's ink either.
    expect(decls('.fd-note', 'color')).toEqual(['var(--bakelite-muted)']);
  });

  it('long text never widens the page: it breaks anywhere, and only a code block scrolls, inside itself', () => {
    for (const sel of ['.fd-plain', '.fd-para', '.fd-list > li', '.fd-inline-code', '.fd-note'])
      expect(decls(sel, 'overflow-wrap'), sel).toEqual(['anywhere']);
    expect(decls('.fd-codeblock', 'overflow-x')).toEqual(['auto']);
    expect(decls('.fd-codeblock', 'white-space')).toEqual(['pre']);
    expect(decls('.fd-codeblock', 'max-inline-size')).toEqual(['100%']);
    expect(decls('.fd-ledger', 'overflow-x')).toEqual(['hidden']);
    expect(decls('.fd-ledger', 'overflow-y')).toEqual(['auto']);
  });

  it('the ledger and a code block show where the keyboard is, at the width of the focus ring', () => {
    for (const sel of ['.fd-ledger:focus-visible', '.fd-codeblock:focus-visible']) {
      expect(decls(sel, 'outline'), sel).toEqual(['var(--focus-width) solid var(--brass)']);
    }
  });

  it('what is said in the ledger has a line length in characters, in both languages', () => {
    expect(decls('.fd-note', 'max-inline-size')).toEqual(['var(--measure-en)']);
    expect(decls('.fd-note:lang(ja)', 'max-inline-size')).toEqual(['var(--measure-ja)']);
  });

  it("the dashed line for older context takes the place of the next entry's rule, so there are not two", () => {
    expect(decls('.fd-ledger__trim', 'border-block-start')).toEqual([
      '1px dashed var(--bakelite-muted)',
    ]);
    expect(decls('.fd-ledger__trim + .fd-entry', 'border-block-start')).toEqual(['0']);
  });

  it('an unfinished code block is drawn differently (not only in colour)', () => {
    expect(decls(".fd-codeblock[data-open='true']", 'border-block-end-style')).toEqual(['dashed']);
  });
});

describe('untrusted text is never turned into markup', () => {
  it('no ledger source makes an element the model could have written: no link, image, frame or script', () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = strip(text);
      expect(code, file).not.toMatch(
        /<(a|img|iframe|script|object|embed|form|svg\s+dangerously)\b/,
      );
      expect(code, file).not.toMatch(/\bhref\s*=|\bsrc\s*=|\bsrcDoc\b|\bformAction\b/);
      expect(code, file).not.toMatch(/\bstyle=\{/);
    }
  });

  it('nothing in the app sets HTML from a string', () => {
    const root = join(import.meta.dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(40);
    const bad = files.filter((f) =>
      /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write\b|\bsetHTMLUnsafe\b/.test(
        strip(readFileSync(f, 'utf8')),
      ),
    );
    expect(bad.map((f) => relative(root, f))).toEqual([]);
  });

  it('the scan sees each way of setting HTML', () => {
    const re =
      /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write\b|\bsetHTMLUnsafe\b/;
    for (const s of [
      '<p dangerouslySetInnerHTML={{ __html: x }} />',
      'el.innerHTML = x',
      'el.outerHTML = x',
      "el.insertAdjacentHTML('beforeend', x)",
      'document.write(x)',
      'el.setHTMLUnsafe(x)',
    ])
      expect(re.test(s), s).toBe(true);
    expect(re.test('const html = x.innerHTML.length')).toBe(false);
  });
});

function code(t: string): string {
  return strip(t);
}
