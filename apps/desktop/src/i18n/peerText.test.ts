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

/** Names that hold an error, a response or a peer's value, wherever they are bound. */
const ERRISH = /^(e|err|error|cause|reason|ex|exception|res|resp|response|problem|peer)$/i;

const nameOf = (n: ts.Node): string | undefined =>
  ts.isIdentifier(n) ? n.text : ts.isPropertyAccessExpression(n) ? n.name.text : undefined;

/** The names bound by `catch (x)` or `catch ({ message })` in a file: whatever they are called, they hold an error. */
function caughtNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name))
      names.add(n.variableDeclaration.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/**
 * `event.detail` of a DOM or React event (the click count) is not an error's: the receiver is a parameter
 * declared with a type that names an Event. Only `detail` is excused, and only for such a receiver.
 */
function isEventParam(n: ts.Node): boolean {
  if (!ts.isIdentifier(n)) return false;
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p))
      for (const prm of p.parameters)
        if (
          ts.isIdentifier(prm.name) &&
          prm.name.text === n.text &&
          prm.type &&
          /Event\b/.test(prm.type.getText())
        )
          return true;
  }
  return false;
}

/**
 * Reads by `x.message`, `x['message']`, `{ message } = x` (also as a parameter), `ownValue(x, 'message')`-style
 * calls that name the field, and the ways an error or response is turned into text or looked into by a name
 * that is not a literal (which would read the field without naming it): `String(e)`, `` `${e}` ``,
 * `'' + e`, `JSON.stringify(e)`, `e.toString()` and `e[key]`, where `e` is a caught value or is called
 * error, err, cause, reason, response, res, ...
 */
function readers(root: string = SRC): string[] {
  const found = new Set<string>();
  for (const f of walk(root).filter((x) => !isTest(x))) {
    const sf = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const caught = caughtNames(sf);
    const errish = (n: ts.Node): boolean => {
      const name = nameOf(n);
      return name !== undefined && (ERRISH.test(name) || caught.has(name));
    };
    const hit = () => found.add(relative(root, f).split('\\').join('/'));
    const visit = (n: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(n) &&
        FIELD.test(n.name.text) &&
        !(n.name.text === 'detail' && isEventParam(n.expression))
      )
        hit();
      if (ts.isElementAccessExpression(n)) {
        if (ts.isStringLiteralLike(n.argumentExpression)) {
          if (FIELD.test(n.argumentExpression.text)) hit();
        } else if (errish(n.expression)) hit(); // e[key]: any field, named at run time
      }
      // { message } = e, { message: m } = e, (({ detail }) => ...)
      if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
        const key = n.propertyName ?? n.name;
        const source = ts.isVariableDeclaration(n.parent.parent)
          ? n.parent.parent.initializer
          : undefined;
        const click =
          ts.isIdentifier(key) && key.text === 'detail' && source && isEventParam(source);
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && FIELD.test(key.text)) {
          if (!click) hit();
        } else if (n.dotDotDotToken) hit(); // { ...rest } = e takes every field, the text included
      }
      if (ts.isCallExpression(n)) {
        for (const a of n.arguments) if (ts.isStringLiteralLike(a) && FIELD.test(a.text)) hit();
        const callee = n.expression;
        const first = n.arguments[0];
        // String(e), JSON.stringify(e)
        if (
          first !== undefined &&
          errish(first) &&
          ((ts.isIdentifier(callee) && callee.text === 'String') ||
            (ts.isPropertyAccessExpression(callee) &&
              ts.isIdentifier(callee.expression) &&
              callee.expression.text === 'JSON' &&
              callee.name.text === 'stringify'))
        )
          hit();
        // e.toString()
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === 'toString' &&
          errish(callee.expression)
        )
          hit();
      }
      // `${e}`
      if (ts.isTemplateSpan(n) && errish(n.expression)) hit();
      // '' + e, e + ''
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        ((errish(n.left) && ts.isStringLiteralLike(n.right)) ||
          (errish(n.right) && ts.isStringLiteralLike(n.left)))
      )
        hit();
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

  it('sees a destructured field, a whole error turned into text, and a field named by a variable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peertext-'));
    const files: Record<string, string> = {
      'destructure.ts':
        'export const f = (e: Error) => { const { message } = e; return message; };\n',
      'destructureRename.ts':
        'export const f = (e: object) => { const { detail: d } = e as { detail: string }; return d; };\n',
      'destructureParam.ts':
        'export const f = ({ statusText }: { statusText: string }) => statusText;\n',
      'destructureRest.ts':
        'export const f = (e: object) => { const { ...all } = e; return all; };\n',
      'string.ts': 'export const f = (e: unknown) => String(e);\n',
      'template.ts': 'export const f = (err: unknown) => `failed: ${err}`;\n',
      'json.ts': 'export const f = (error: unknown) => JSON.stringify(error);\n',
      'toString.ts': 'export const f = (cause: object) => cause.toString();\n',
      'varKey.ts': 'export const f = (e: Record<string, string>, key: string) => e[key];\n',
      'concat.ts': "export const f = (reason: unknown) => 'x' + reason;\n",
      'caught.ts':
        'export const f = () => { try { return 1; } catch (boom) { return String(boom); } };\n',
      'response.ts': 'export const f = (res: Record<string, string>, k: string) => res[k];\n',
    };
    // None of these read the text of an error or response; a scan that flags them would be noise.
    const quiet: Record<string, string> = {
      'count.ts':
        'export const f = (n: number, name: string, m: Record<string, string>, k: string) => String(n) + `${name}` + m[k] + JSON.stringify(m);\n',
      'event.tsx': 'export const f = (e: MouseEvent) => e.detail;\n',
      'eventDestructure.tsx':
        'export const f = (e: MouseEvent) => { const { detail } = e; return detail; };\n',
      'catchUnused.ts': 'export const f = () => { try { return 1; } catch { return 2; } };\n',
    };
    try {
      for (const [n, c] of Object.entries({ ...files, ...quiet })) writeFileSync(join(dir, n), c);
      expect(readers(dir)).toEqual(Object.keys(files).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an event that is not declared as one does not excuse `.detail`', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peertext-'));
    try {
      writeFileSync(
        join(dir, 'a.ts'),
        'export const f = (e: Error) => (e as unknown as { detail: string }).detail;\n',
      );
      writeFileSync(
        join(dir, 'b.ts'),
        'export const f = (e: object) => { const { detail } = e as { detail: string }; return detail; };\n',
      );
      expect(readers(dir)).toEqual(['a.ts', 'b.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the scan really walks the app source (it finds files, so an empty result means none read)', () => {
    expect(walk(SRC).filter((f) => !isTest(f)).length).toBeGreaterThan(20);
  });
});
