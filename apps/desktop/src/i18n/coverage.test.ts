// SPDX-License-Identifier: Apache-2.0
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import en from './en.json';
import ja from './ja.json';

/**
 * The floor under the words of the app, enforced on the source itself so that a screen added later
 * cannot skip it:
 *  - every key the code names exists in both languages, and every key has a user (or is reserved);
 *  - a Japanese string is not the English one with a different key (proper names excepted);
 *  - words the person reads are never typed into JSX: they come from t() (a scan of the syntax tree of
 *    src/features, src/ui, src/app and App.tsx, with a closed list of exceptions).
 * Dynamic keys are found as patterns (`t(\`cord.${s}\`)`) and must match at least one key.
 */
const SRC = join(import.meta.dirname, '..');
const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
const KEYS = Object.keys(EN);
const NAMESPACES = new Set(KEYS.map((k) => k.split('.')[0]!));
const KEYLIKE = /^[a-z][A-Za-z]*(\.[A-Za-z0-9_]+)+$/;

/** Words that are the same in both languages on purpose: a product name, a term kept as it is. */
const SAME_IN_BOTH = new Set(['app.name', 'stamp.target']);

/** Keys with no user yet, by prefix, and the task that will use them. Closed: a new prefix is a decision. */
const RESERVED: Record<string, string> = {
  'entry.': 'Task 14 (ledger)',
  'key.': 'Task 15 (composer)',
};

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

const isTest = (p: string) => /\.test\.tsx?$/.test(p) || /[/\\]testkit[^/\\]*$/.test(p);
const rel = (p: string) => relative(SRC, p).split('\\').join('/');
const parse = (file: string, text: string) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

/* ----------------------------------------------------------------------------------- the words in JSX */

const TEXT_ATTRS = new Set([
  'aria-label',
  'aria-description',
  'aria-roledescription',
  'aria-valuetext',
  'aria-placeholder',
  'title',
  'placeholder',
  'alt',
  'label',
  'hint',
  'speaker',
]);
const hasWords = (s: string) => /\p{L}/u.test(s);

/** The string literals an expression can put on screen as they are (through ?:, ||, ??, &&, templates). */
function literalsOf(e: ts.Expression): string[] {
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (ts.isTemplateExpression(e))
    return [e.head.text, ...e.templateSpans.map((s) => s.literal.text)];
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))
    return literalsOf(e.expression);
  if (ts.isConditionalExpression(e)) return [...literalsOf(e.whenTrue), ...literalsOf(e.whenFalse)];
  if (ts.isBinaryExpression(e)) {
    const k = e.operatorToken.kind;
    if (
      k === ts.SyntaxKind.BarBarToken ||
      k === ts.SyntaxKind.QuestionQuestionToken ||
      k === ts.SyntaxKind.AmpersandAmpersandToken
    )
      return [...literalsOf(e.left), ...literalsOf(e.right)];
    if (k === ts.SyntaxKind.PlusToken) return [...literalsOf(e.left), ...literalsOf(e.right)];
  }
  return [];
}

/** User-facing strings typed into JSX in `text`: JSX text, text attributes, and child expressions. */
function hardcodedIn(file: string, text: string): string[] {
  const sf = parse(file, text);
  const out: string[] = [];
  const at = (n: ts.Node, s: string) =>
    out.push(`${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${s.trim()}`);
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n) && n.text.trim() !== '') at(n, n.text);
    if (ts.isJsxAttribute(n) && TEXT_ATTRS.has(n.name.getText(sf)) && n.initializer) {
      const init = n.initializer;
      const lits = ts.isStringLiteral(init)
        ? [init.text]
        : ts.isJsxExpression(init) && init.expression
          ? literalsOf(init.expression)
          : [];
      for (const s of lits) if (hasWords(s)) at(n, s);
    }
    if (
      ts.isJsxExpression(n) &&
      n.expression &&
      (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))
    )
      for (const s of literalsOf(n.expression)) if (hasWords(s)) at(n, s);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const SCANNED = [join(SRC, 'features'), join(SRC, 'ui'), join(SRC, 'app'), join(SRC, 'App.tsx')];
const scannedFiles = () =>
  SCANNED.flatMap((p) => (p.endsWith('.tsx') ? [p] : walk(p))).filter((f) => !isTest(f));

/** Closed list of files allowed to hold a literal in JSX, and why. Every entry must still be needed. */
const EXCLUDED: Record<string, string> = {};

describe('words are not typed into JSX', () => {
  it('no hardcoded user-facing string in src/features, src/ui, src/app and App.tsx', () => {
    const bad: string[] = [];
    for (const f of scannedFiles())
      if (!(rel(f) in EXCLUDED))
        for (const h of hardcodedIn(f, readFileSync(f, 'utf8'))) bad.push(`${rel(f)}:${h}`);
    expect(bad).toEqual([]);
  });

  it('the scan looks at real files (ui and app are not empty), so a clean result means something', () => {
    const files = scannedFiles().map(rel);
    expect(files).toEqual(
      expect.arrayContaining(['ui/Cord.tsx', 'ui/Entry.tsx', 'ui/Stamp.tsx', 'ui/Key.tsx']),
    );
    expect(files).toEqual(expect.arrayContaining(['App.tsx', 'app/shell/Theme.tsx']));
  });

  it('every exception is still needed', () => {
    for (const f of Object.keys(EXCLUDED)) {
      expect(existsSync(join(SRC, f)), f).toBe(true);
      expect(hardcodedIn(f, readFileSync(join(SRC, f), 'utf8')).length, f).toBeGreaterThan(0);
    }
  });

  it('the scan catches each way of typing words into JSX, and lets t() and symbols through', () => {
    const f = 'x.tsx';
    const flagged = (src: string) => hardcodedIn(f, src).length;
    expect(flagged('export const A = () => <p>こんにちは</p>;')).toBe(1);
    expect(flagged('export const A = () => <p>Hello <b>{n}</b> items</p>;')).toBe(2);
    expect(flagged('export const A = () => <p>{"Hello"}</p>;')).toBe(1);
    expect(flagged('export const A = () => <p>{ok ? "Yes" : t("k.a")}</p>;')).toBe(1);
    expect(flagged('export const A = () => <p>{x || "none"}</p>;')).toBe(1);
    expect(flagged('export const A = () => <p>{`Hi ${n}`}</p>;')).toBe(1);
    expect(flagged('export const A = () => <i aria-label="Close" />;')).toBe(1);
    expect(flagged('export const A = () => <i title={"Close"} />;')).toBe(1);
    expect(
      flagged('export const A = () => <K label="Send" hint={ok ? "a b" : undefined} />;'),
    ).toBe(2);
    expect(flagged('export const A = () => <Entry speaker={"You"} />;')).toBe(1);
    // not user-facing: words from t(), a numeric or symbol-only literal, technical attributes
    expect(flagged('export const A = () => <p>{t("error.auth")}</p>;')).toBe(0);
    expect(flagged('export const A = () => <p>{"·"}</p>;')).toBe(0);
    expect(
      flagged('export const A = () => <p className="fd-x" data-role="user" d="M0 0" />;'),
    ).toBe(0);
    expect(flagged('export const A = () => <p>   {n}   </p>;')).toBe(0);
    expect(flagged('export const D = { a: "Hello" };')).toBe(0);
  });
});

/* ------------------------------------------------------------------------------- keys and the code */

const CODE = walk(SRC).filter((f) => !isTest(f));
const SOURCES = new Map(CODE.map((f) => [f, parse(f, readFileSync(f, 'utf8'))]));

function inTypePosition(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
    if (ts.isLiteralTypeNode(p) || ts.isTypeNode(p)) return true;
  }
  return false;
}

function namedKeys(): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  for (const [file, sf] of SOURCES) {
    const visit = (n: ts.Node) => {
      if (
        ts.isStringLiteralLike(n) &&
        !inTypePosition(n) &&
        KEYLIKE.test(n.text) &&
        NAMESPACES.has(n.text.split('.')[0]!)
      )
        out.push({
          file: rel(file),
          line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
          text: n.text,
        });
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** `cord.${state}` becomes a pattern over the key space. */
function patterns(): { file: string; re: RegExp; shown: string }[] {
  const out: { file: string; re: RegExp; shown: string }[] = [];
  for (const [file, sf] of SOURCES) {
    const visit = (n: ts.Node) => {
      if (ts.isTemplateExpression(n) && !inTypePosition(n)) {
        const parts = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)];
        const stem = parts[0]!.replace(/\.$/, '');
        if (NAMESPACES.has(stem.split('.')[0]!) && /^[a-z][A-Za-z]*(\.|$)/.test(parts[0]!))
          out.push({
            file: rel(file),
            shown: parts.join('${…}'),
            re: new RegExp(
              '^' +
                parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[A-Za-z0-9_.-]+') +
                '$',
            ),
          });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

describe('keys: what the code names and what the files hold', () => {
  const named = namedKeys();

  it('every key the code names exists in both languages', () => {
    const missing = named.filter((l) => !(l.text in EN) || !(l.text in JA));
    expect(missing.map((l) => `${l.file}:${l.line} ${l.text}`)).toEqual([]);
  });

  it('every dynamic key pattern matches at least one key', () => {
    const dead = patterns().filter((p) => !KEYS.some((k) => p.re.test(k)));
    expect(dead.map((p) => `${p.file} ${p.shown}`)).toEqual([]);
  });

  it('the scan finds keys in the code (so "none missing" is not an empty result)', () => {
    expect(named.length).toBeGreaterThan(20);
    expect(named.map((l) => l.text)).toContain('error.auth');
  });

  it('every key is used by the code, or is reserved by prefix for a later task', () => {
    const used = new Set(named.map((l) => l.text));
    const pats = patterns();
    const unused = KEYS.filter(
      (k) =>
        !used.has(k) &&
        !pats.some((p) => p.re.test(k)) &&
        !Object.keys(RESERVED).some((prefix) => k.startsWith(prefix)),
    );
    expect(unused).toEqual([]);
  });

  it('a reserved prefix is not empty (no stale reservation)', () => {
    for (const prefix of Object.keys(RESERVED))
      expect(
        KEYS.some((k) => k.startsWith(prefix)),
        prefix,
      ).toBe(true);
  });

  it('a Japanese string is not the English one under another key (proper names excepted)', () => {
    const same = KEYS.filter((k) => EN[k] === JA[k] && !SAME_IN_BOTH.has(k));
    expect(same).toEqual([]);
    for (const k of SAME_IN_BOTH) expect(EN[k], k).toBe(JA[k]);
  });

  it('Japanese sentences do not carry untranslated English words (other than names and units)', () => {
    // Names, and the literal file, setting and address parts the person has to recognise (relay.json,
    // allowed_origins, http://127.0.0.1, localhost): they are not translated on purpose.
    const allowed =
      /^(Frapto|Relay|Desktop|target|Relay Desktop|frapto-relay|relay|json|allowed|origins|http|localhost)$/;
    for (const k of KEYS) {
      const words = (JA[k] ?? '').replace(/{{[^}]*}}/g, '').match(/[A-Za-z][A-Za-z-]+/g) ?? [];
      for (const w of words) expect(w, `${k}: ${JA[k]}`).toMatch(allowed);
    }
  });

  it('every screen-facing area has words for its failure: error.* is complete for every code', () => {
    // the per-type coverage is in keys.test.ts; this pins that the area exists at all
    expect(KEYS.filter((k) => k.startsWith('error.')).length).toBeGreaterThanOrEqual(15);
  });
});
