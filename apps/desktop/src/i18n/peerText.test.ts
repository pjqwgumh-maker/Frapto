// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Text that Relay, a provider or the model wrote is not ours: it can echo a value the person typed and it
 * is in no language we chose. The screens show a fixed sentence chosen by a code instead (i18n/keys.ts).
 * This is the closed list of source files that even READ the text of an error or of a response: `message`,
 * `detail`, `problems`, `stack`, `statusText` or `headers` of something, by property access or by
 * naming the field to the safe reader. It is empty on purpose: the error classes are recognised by their
 * own data fields (chat/errors.ts) and the stamp is parsed field by field (chat/stamp.ts).
 *
 * A new file that reads one fails here, and so does an entry that no longer does. A file that renders
 * (a .tsx) can never be on the list: text read there would reach the DOM. To add a non-rendering module,
 * decide that the text never reaches the screen, and say where it goes.
 */
const SRC = join(import.meta.dirname, '..');
const FIELD = /^(message|detail|problems|stack|statusText|headers)$/;

/** LOCAL: our own plumbing, the text is never shown as it is. There is no RENDERS: nothing may render it. */
const ALLOWED: Record<string, 'LOCAL'> = {};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

const isTest = (p: string) => /\.test\.tsx?$/.test(p) || /[/\\]testkit[^/\\]*$/.test(p);

/** Reads by `x.message`, `x['message']` or `ownValue(x, 'message')`-style calls that name the field. */
function readers(root: string = SRC): string[] {
  const found = new Set<string>();
  for (const f of walk(root).filter((x) => !isTest(x))) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const hit = () => found.add(relative(root, f).split('\\').join('/'));
    const visit = (n: ts.Node) => {
      if (ts.isPropertyAccessExpression(n) && FIELD.test(n.name.text)) hit();
      if (
        ts.isElementAccessExpression(n) &&
        ts.isStringLiteralLike(n.argumentExpression) &&
        FIELD.test(n.argumentExpression.text)
      )
        hit();
      if (ts.isCallExpression(n))
        for (const a of n.arguments) if (ts.isStringLiteralLike(a) && FIELD.test(a.text)) hit();
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...found].sort();
}

describe('which files read the text of an error or a response', () => {
  it('is exactly the list above: a new reader fails, and so does a stale entry', () => {
    expect(readers()).toEqual(Object.keys(ALLOWED).sort());
  });

  it('no file that renders (.tsx) is, or can be, on the list', () => {
    for (const f of Object.keys(ALLOWED)) expect(f).not.toMatch(/\.tsx$/);
  });

  it('the scan sees every way of reading, and nothing in a file that only names the words', () => {
    // an empty scan would make the list test pass for the wrong reason
    const dir = mkdtempSync(join(tmpdir(), 'peertext-'));
    try {
      writeFileSync(join(dir, 'dot.tsx'), 'export const x = (e: Error) => e.message;\n');
      writeFileSync(join(dir, 'index.ts'), "export const x = (e: object) => e['detail'];\n");
      writeFileSync(
        join(dir, 'safe.ts'),
        "declare function ownValue(o: unknown, k: string): unknown;\nexport const x = (e: unknown) => ownValue(e, 'statusText');\n",
      );
      writeFileSync(join(dir, 'hdr.ts'), 'export const x = (r: Response) => r.headers;\n');
      writeFileSync(
        join(dir, 'inert.ts'),
        "export const k = 'message'; const o = { message: 1 }; export const n = o;\n",
      );
      writeFileSync(join(dir, 'leaks.test.ts'), 'export const t = (e: Error) => e.message;\n');
      expect(readers(dir)).toEqual(['dot.tsx', 'hdr.ts', 'index.ts', 'safe.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the scan really walks the app source (it finds files, so an empty result means none read)', () => {
    expect(walk(SRC).filter((f) => !isTest(f)).length).toBeGreaterThan(20);
  });
});
