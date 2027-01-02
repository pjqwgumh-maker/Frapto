// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The relay token is a `Secret` (api-client): it prints as "[redacted]" and is only opened by `.reveal()`.
 * This is the closed list of source files that take the token out of a connection (`info.token`,
 * `info['token']`, `{ token } = info`, `{ token: t } = info`, `{ ...info }`-style rests) or open a secret
 * (`.reveal`). A screen (.tsx) other than the app root and the connection form is never on it: nothing that draws may hold the token.
 *
 * A new reader fails here and so does a stale entry. To add one, decide where the token goes and say so.
 */
const SRC = join(import.meta.dirname, '..');

/**
 * - app/connection/tauriSource.ts: the payload from the shell, wrapped in a Secret at once.
 * - App.tsx hands the Secret on to the relay client's dependencies at send time.
 * - chat/runTurn.ts gives it to the client and to the redactor. Neither of these opens it (no `.reveal`).
 * - features/gate/Connect.tsx: only `ERROR_KEY.token`, the catalogue key of the field's error sentence (the
 *   field itself is uncontrolled and is read through a ref, as `value`, never as `token`).
 */
const TOKEN_ALLOWED = [
  'App.tsx',
  'app/connection/tauriSource.ts',
  'chat/runTurn.ts',
  'features/gate/Connect.tsx',
];
/** The two screens that may be on the list: the app root and the manual-connection form. */
const SCREENS_ALLOWED = ['App.tsx', 'features/gate/Connect.tsx'];
const REVEAL_ALLOWED: string[] = [];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}
const isTest = (p: string) => /\.test\.tsx?$/.test(p) || /[/\\]testkit[^/\\]*$/.test(p);

function scan(root: string): { token: string[]; reveal: string[] } {
  const token = new Set<string>();
  const reveal = new Set<string>();
  for (const f of walk(root).filter((x) => !isTest(x))) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const rel = relative(root, f).split('\\').join('/');
    const visit = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n)) {
        if (n.name.text === 'token') token.add(rel);
        if (n.name.text === 'reveal') reveal.add(rel);
      }
      if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
        if (n.argumentExpression.text === 'token') token.add(rel);
        if (n.argumentExpression.text === 'reveal') reveal.add(rel);
      }
      if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
        const key = n.propertyName ?? n.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === 'token')
          token.add(rel);
        if (n.dotDotDotToken) token.add(rel); // a rest takes the token along with the rest
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { token: [...token].sort(), reveal: [...reveal].sort() };
}

describe('which files take the relay token out of a connection or open a secret', () => {
  it('is exactly the lists above, and no list names a screen other than the two above', () => {
    const found = scan(SRC);
    expect(found.token).toEqual([...TOKEN_ALLOWED].sort());
    expect(found.reveal).toEqual([...REVEAL_ALLOWED].sort());
    for (const f of [...TOKEN_ALLOWED, ...REVEAL_ALLOWED])
      if (/\.tsx$/.test(f)) expect(SCREENS_ALLOWED).toContain(f);
    expect(REVEAL_ALLOWED.filter((f) => /\.tsx$/.test(f))).toEqual([]);
  });

  it('sees every way of taking it, and nothing in a file that only names the word', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tokenreads-'));
    const files: Record<string, string> = {
      'dot.ts': 'export const f = (i: { token: unknown }) => i.token;\n',
      'index.ts': "export const f = (i: Record<string, unknown>) => i['token'];\n",
      'destructure.ts':
        'export const f = (i: { token: unknown }) => { const { token } = i; return token; };\n',
      'rename.ts':
        'export const f = (i: { token: unknown }) => { const { token: t } = i; return t; };\n',
      'param.ts': 'export const f = ({ token }: { token: unknown }) => token;\n',
      'rest.ts': 'export const f = (i: object) => { const { ...all } = i; return all; };\n',
      'reveal.ts': 'export const f = (s: { reveal(): string }) => s.reveal();\n',
      'revealIndex.ts': "export const f = (s: Record<string, () => string>) => s['reveal']();\n",
    };
    const quiet: Record<string, string> = {
      'words.ts': "export const k = 'token'; export const o = { token: 1 }; export const n = o;\n",
      'leak.test.ts': 'export const t = (i: { token: string }) => i.token;\n',
    };
    try {
      for (const [n, c] of Object.entries({ ...files, ...quiet })) writeFileSync(join(dir, n), c);
      const found = scan(dir);
      expect(found.token).toEqual(
        ['destructure.ts', 'dot.ts', 'index.ts', 'param.ts', 'rename.ts', 'rest.ts'].sort(),
      );
      expect(found.reveal).toEqual(['reveal.ts', 'revealIndex.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('walks the app source (an empty scan would pass for the wrong reason)', () => {
    expect(walk(SRC).filter((f) => !isTest(f)).length).toBeGreaterThan(20);
  });
});
