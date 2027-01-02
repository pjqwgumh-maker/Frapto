// SPDX-License-Identifier: Apache-2.0
//
// The design plan's refusals for the transcript, and the rules for untrusted text, checked on its own
// stylesheet and sources (the primitives' are in src/ui/design.test.ts).
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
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
    const files = sourceFiles(root);
    expect(files.length).toBeGreaterThan(40);
    expect(htmlSetters(root)).toEqual([]);
  });

  it('the scan sees each way of setting HTML, and nothing in a file that only says the words', () => {
    const dir = mkdtempSync(join(tmpdir(), 'htmlset-'));
    const files: Record<string, string> = {
      'dangerous.tsx': 'export const A = () => <p dangerouslySetInnerHTML={{ __html: "x" }} />;\n',
      'srcDocAttr.tsx': 'export const A = () => <iframe srcDoc="x" />;\n',
      'inner.ts': 'export const f = (el: Element, x: string) => { el.innerHTML = x; };\n',
      'innerPlus.ts': 'export const f = (el: Element, x: string) => { el.innerHTML += x; };\n',
      'innerIndex.ts': 'export const f = (el: Element, x: string) => { el["innerHTML"] = x; };\n',
      'innerVarKeyObject.ts':
        'export const f = (el: Element, innerHTML: string) => Object.assign(el, { innerHTML });\n',
      'innerProp.ts':
        'export const f = (el: Element, x: string) => Object.assign(el, { innerHTML: x });\n',
      'innerDestructure.ts':
        'export const f = (el: Element) => { const { innerHTML } = el; return innerHTML; };\n',
      'outer.ts': 'export const f = (el: Element, x: string) => { el.outerHTML = x; };\n',
      'insert.ts':
        "export const f = (el: Element, x: string) => el.insertAdjacentHTML('beforeend', x);\n",
      'parser.ts':
        "export const f = (x: string) => new DOMParser().parseFromString(x, 'text/html');\n",
      'parserName.ts': 'export const P = DOMParser;\n',
      'parseOnly.ts':
        "export const f = (p: { parseFromString(x: string): unknown }) => p.parseFromString('x');\n",
      'range.ts': 'export const f = (r: Range, x: string) => r.createContextualFragment(x);\n',
      'srcdoc.ts': "export const f = (el: Element, x: string) => el.setAttribute('srcdoc', x);\n",
      'setHtml.ts':
        'export const f = (el: { setHTML(x: string): void }, x: string) => el.setHTML(x);\n',
      'setHtmlUnsafe.ts':
        'export const f = (el: { setHTMLUnsafe(x: string): void }, x: string) => el.setHTMLUnsafe(x);\n',
      'write.ts': 'export const f = (x: string) => document.write(x);\n',
      'writeln.ts': 'export const f = (x: string) => document.writeln(x);\n',
    };
    const quiet: Record<string, string> = {
      'words.ts':
        '// innerHTML, DOMParser and srcdoc are named only in this comment\nexport const n = 1;\n',
      'text.ts': 'export const f = (el: Element, x: string) => { el.textContent = x; };\n',
      'write.test.ts': 'export const f = (el: Element, x: string) => { el.innerHTML = x; };\n',
      'other.ts': 'export const f = (w: { write(x: string): void }, x: string) => w.write(x);\n',
    };
    try {
      for (const [n, c] of Object.entries({ ...files, ...quiet })) writeFileSync(join(dir, n), c);
      expect(htmlSetters(dir)).toEqual(Object.keys(files).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const sourceFiles = (root: string): string[] => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  return files;
};

/** Every name by which HTML can be made from a string (as a name, a property, a key or a string). */
const HTML_NAMES = new Set([
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'setHTML',
  'setHTMLUnsafe',
  'createContextualFragment',
  'DOMParser',
  'parseFromString',
  'srcdoc',
  'srcDoc',
]);

/**
 * The files that name any of them in code (comments do not count): reading `innerHTML` is included on
 * purpose, the app has no use for it. `document.write` and `document.writeln` too.
 */
function htmlSetters(root: string): string[] {
  const found = new Set<string>();
  for (const f of sourceFiles(root)) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const rel = relative(root, f).split('\\').join('/');
    const visit = (n: ts.Node) => {
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && HTML_NAMES.has(n.text))
        found.add(rel);
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === 'document' &&
        /^(write|writeln)$/.test(n.name.text)
      )
        found.add(rel);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...found].sort();
}

function code(t: string): string {
  return strip(t);
}
