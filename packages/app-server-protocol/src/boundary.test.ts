// SPDX-License-Identifier: Apache-2.0
// The two boundaries of the app-server packages, checked by reading the source (not by trusting a convention):
//   - @frapto/app-server-protocol runs in the browser (Frapto Desktop): it imports nothing but itself and nothing
//     from Node, and has no dependencies;
//   - the main entry of @frapto/app-server-client is browser-safe too: everything reachable from src/index.ts
//     imports no Node module; only the `./node` entry (src/node.ts) may.
// The checker reads the syntax tree with the TypeScript compiler, so `import type`, `export … from`, `import x =
// require()`, `import('…')`, `require('…')`, `typeof import('…')` and `/// <reference>` are all seen; an import
// whose specifier is not a plain string is reported, never skipped. The checker is itself tested against every
// one of those spellings and against planted violations in a temporary source tree.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, test } from 'vitest';
import * as limits from './limits';

// ---------- the checker ----------

interface Ref {
  kind: string;
  /** The module specifier, the global's name, or null when it is not a plain string (cannot be analysed). */
  spec: string | null;
  line: number;
}

/** Globals that exist only in Node (or that open a way to its modules). A browser has none of them. */
const NODE_GLOBALS = new Set(['process', 'Buffer', 'require', '__dirname', '__filename']);
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const NODE_MODULES = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

function referencesOf(fileName: string, text: string): Ref[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const out: Ref[] = [];
  const line = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const plain = (n: ts.Node | undefined): string | null =>
    n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
      ? n.text
      : null;
  const isPropertyName = (n: ts.Identifier): boolean => {
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p)) return p.name === n;
    return (
      (ts.isPropertyAssignment(p) ||
        ts.isPropertySignature(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isMethodDeclaration(p) ||
        ts.isMethodSignature(p)) &&
      p.name === n
    );
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier !== undefined) {
        out.push({
          kind: ts.isImportDeclaration(n) ? 'import' : 'export-from',
          spec: plain(n.moduleSpecifier),
          line: line(n),
        });
      }
    } else if (ts.isImportEqualsDeclaration(n)) {
      if (ts.isExternalModuleReference(n.moduleReference)) {
        out.push({
          kind: 'import-equals',
          spec: plain(n.moduleReference.expression),
          line: line(n),
        });
      }
    } else if (ts.isCallExpression(n)) {
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        out.push({ kind: 'dynamic-import', spec: plain(n.arguments[0]), line: line(n) });
      } else if (ts.isIdentifier(n.expression) && n.expression.text === 'require') {
        out.push({ kind: 'require', spec: plain(n.arguments[0]), line: line(n) });
      }
    } else if (ts.isImportTypeNode(n)) {
      out.push({
        kind: 'import-type',
        spec: ts.isLiteralTypeNode(n.argument) ? plain(n.argument.literal) : null,
        line: line(n),
      });
    } else if (ts.isIdentifier(n) && NODE_GLOBALS.has(n.text) && !isPropertyName(n)) {
      const isRequireCall =
        n.text === 'require' && ts.isCallExpression(n.parent) && n.parent.expression === n;
      if (!isRequireCall) out.push({ kind: 'node-global', spec: n.text, line: line(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  text.split(/\r?\n/).forEach((l, i) => {
    if (/^\s*\/\/\/\s*<(reference|amd-)/.test(l))
      out.push({ kind: 'triple-slash', spec: l.trim(), line: i + 1 });
  });
  return out;
}

const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/** `./x`, `./x.js` and `./x/` resolve to a source file the way the bundler does; null when nothing is there. */
function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.[cm]?[jt]sx?$/, '');
  const candidates = [
    base,
    ...TS_EXTENSIONS.map((e) => stem + e),
    ...TS_EXTENSIONS.map((e) => join(stem, `index${e}`)),
  ];
  return candidates.find(isFile) ?? null;
}

interface Context {
  /** The package's `src` directory: a relative import may not leave it. */
  srcRoot: string;
  /** The bare specifiers (package names) that may be imported. */
  allowBare: readonly string[];
}

/** One message per way `ref`, found in `file`, crosses the boundary; the resolved file for a good relative import. */
function judge(file: string, ref: Ref, ctx: Context): { problem?: string; target?: string } {
  const where = `${relative(ctx.srcRoot, file)}:${ref.line}`;
  if (ref.kind === 'node-global')
    return { problem: `${where} uses the Node global \`${ref.spec}\`` };
  if (ref.kind === 'triple-slash')
    return { problem: `${where} has a triple-slash directive (${ref.spec})` };
  if (ref.spec === null)
    return {
      problem: `${where} has a ${ref.kind} whose specifier is not a plain string (cannot be checked)`,
    };
  const spec = ref.spec;
  if (spec.startsWith('node:') || NODE_MODULES.has(spec))
    return { problem: `${where} imports the Node module \`${spec}\`` };
  if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
    const target = resolveRelative(file, spec);
    if (target === null)
      return { problem: `${where} imports \`${spec}\`, which does not resolve to a file` };
    if (relative(ctx.srcRoot, target).startsWith('..'))
      return { problem: `${where} imports \`${spec}\`, which leaves the package` };
    if (TEST_FILE.test(target)) return { problem: `${where} imports the test file \`${spec}\`` };
    return { target };
  }
  if (ctx.allowBare.includes(spec)) return {};
  return {
    problem: `${where} imports \`${spec}\`, which is not allowed here (allowed: ${ctx.allowBare.join(', ') || 'nothing but relative paths'})`,
  };
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (CODE_EXTENSIONS.some((x) => e.name.endsWith(x))) out.push(p);
  }
  return out.sort();
}

function scan(file: string, ctx: Context): { problems: string[]; targets: string[] } {
  const problems: string[] = [];
  const targets: string[] = [];
  for (const ref of referencesOf(file, readFileSync(file, 'utf8'))) {
    const r = judge(file, ref, ctx);
    if (r.problem !== undefined) problems.push(r.problem);
    if (r.target !== undefined) targets.push(r.target);
  }
  return { problems, targets };
}

/** Every non-test source file of the protocol package: relative imports inside the package, nothing else. */
function checkProtocolSources(srcRoot: string): string[] {
  const ctx: Context = { srcRoot, allowBare: [] };
  return sourceFiles(srcRoot)
    .filter((f) => !TEST_FILE.test(f))
    .flatMap((f) => scan(f, ctx).problems);
}

/** Everything reachable from src/index.ts, never entering src/node.ts (reaching it is itself a violation). */
function checkClientMainEntry(srcRoot: string): string[] {
  const ctx: Context = { srcRoot, allowBare: ['@frapto/app-server-protocol'] };
  const entry = join(srcRoot, 'index.ts');
  const nodeEntry = join(srcRoot, 'node.ts');
  const problems: string[] = [];
  if (!isFile(entry)) return ['src/index.ts does not exist'];
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file === nodeEntry) {
      problems.push('the main entry reaches src/node.ts, the Node-only entry');
      continue;
    }
    const r = scan(file, ctx);
    problems.push(...r.problems);
    queue.push(...r.targets.filter((t) => CODE_EXTENSIONS.some((x) => t.endsWith(x))));
  }
  return problems;
}

// ---------- the repository ----------

const protocolDir = fileURLToPath(new URL('..', import.meta.url));
const clientDir = resolve(protocolDir, '..', 'app-server-client');
const manifest = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;

describe('the workspaces', () => {
  test('the protocol package imports nothing but itself', () => {
    const files = sourceFiles(join(protocolDir, 'src')).filter((f) => !TEST_FILE.test(f));
    expect(files.map((f) => relative(protocolDir, f))).toContain('src/limits.ts'); // the scan is not vacuous
    expect(checkProtocolSources(join(protocolDir, 'src'))).toEqual([]);
  });

  test('the protocol package has no dependencies', () => {
    const m = manifest(protocolDir);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(Object.keys((m[field] ?? {}) as object), field).toEqual([]);
    }
    expect(m['bundleDependencies']).toBeUndefined();
    expect(m['private']).toBe(true);
  });

  test("the client's main entry imports no node: module", () => {
    expect(checkClientMainEntry(join(clientDir, 'src'))).toEqual([]);
  });

  test('the client depends on the protocol package and nothing else', () => {
    const m = manifest(clientDir);
    expect(m['dependencies']).toEqual({ '@frapto/app-server-protocol': 'workspace:*' });
    expect(m['private']).toBe(true);
    for (const field of ['peerDependencies', 'optionalDependencies'])
      expect(m[field] ?? {}, field).toEqual({});
  });

  test('every entry point the manifests name is a file', () => {
    const p = manifest(protocolDir);
    for (const f of [p['main'], p['types']])
      expect(isFile(join(protocolDir, String(f))), String(f)).toBe(true);
    const exportsMap = manifest(clientDir)['exports'] as Record<string, string>;
    expect(exportsMap).toEqual({ '.': './src/index.ts', './node': './src/node.ts' });
    for (const f of Object.values(exportsMap)) expect(isFile(join(clientDir, f)), f).toBe(true);
  });

  test('limits are the documented values', () => {
    const documented = {
      MAX_LINE_BYTES_IN: 1_048_576,
      MAX_LINE_BYTES_OUT: 4_194_304,
      MAX_JSON_DEPTH: 32,
      MAX_INFLIGHT_REQUESTS: 32,
      MAX_PENDING_SERVER_REQUESTS: 8,
      MAX_QUEUE_BYTES: 8_388_608,
      MAX_DELTA_CHUNK_BYTES: 16_384,
      MAX_SESSIONS: 8,
      MAX_SEND_TEXT_BYTES: 524_288,
      MAX_CONSECUTIVE_PROTOCOL_ERRORS: 50,
      DEFAULT_APPROVAL_TIMEOUT_MS: 600_000,
      DEFAULT_REQUEST_TIMEOUT_MS: 30_000,
      MAX_ID_LENGTH: 64,
    };
    for (const [name, value] of Object.entries(documented)) {
      expect((limits as Record<string, unknown>)[name], name).toBe(value);
    }
    // Whatever else a later task adds to limits.ts is a positive whole number (a limit, not a function or a string).
    for (const [name, value] of Object.entries(limits)) {
      expect(Number.isSafeInteger(value) && (value as number) > 0, name).toBe(true);
    }
    // The package's entry point re-exports them, so a client can `import { MAX_SESSIONS } from '@frapto/app-server-protocol'`.
    return import('./index').then((entry) => {
      for (const name of Object.keys(documented))
        expect((entry as Record<string, unknown>)[name], name).toBe(
          (documented as Record<string, number>)[name],
        );
    });
  });
});

// ---------- the checker is not blind ----------

const ctx: Context = { srcRoot: '/pkg/src', allowBare: ['@frapto/app-server-protocol'] };
const judgeText = (text: string): string[] =>
  referencesOf('/pkg/src/a.ts', text)
    .map((r) => judge('/pkg/src/a.ts', r, ctx).problem)
    .filter((p): p is string => p !== undefined);

describe('the boundary checker', () => {
  test('sees every way of writing an import of a Node module', () => {
    const spellings = [
      `import fs from 'node:fs';`,
      `import 'node:fs';`,
      `import type { Stats } from 'node:fs';`,
      `import { type Stats } from 'node:fs';`,
      `import * as fs from "node:fs";`,
      `export * from 'node:fs';`,
      `export { readFileSync } from 'node:fs';`,
      `export type { Stats } from 'node:fs';`,
      `import fs = require('node:fs');`,
      `const fs = await import('node:fs');`,
      `const fs = await import(\`node:fs\`);`,
      `const fs = require('node:fs');`,
      `type S = import('node:fs').Stats;`,
      `let s: typeof import('node:fs');`,
      `import fs from 'fs';`,
      `import { join } from 'path/posix';`,
      `import { readFile } from 'fs/promises';`,
      `import test from 'node:test';`,
      `import { DatabaseSync } from 'node:sqlite';`,
    ];
    for (const s of spellings) {
      const problems = judgeText(s);
      expect(problems.length, s).toBe(1);
      expect(problems[0], s).toMatch(/Node module/);
    }
  });

  test('reports an import whose specifier it cannot read, and the globals and directives that open a way to Node', () => {
    const cannot = [
      `const m = await import(name);`,
      `const m = await import('node:' + 'fs');`,
      `const m = await import(\`node:\${x}\`);`,
      `const m = require(name);`,
      `type T = import(Name).X;`,
      `import x = require(name);`,
    ];
    for (const s of cannot) expect(judgeText(s).join('\n'), s).toMatch(/not a plain string/);
    const globals = [
      `const p = process.env.HOME;`,
      `const b = Buffer.from('x');`,
      `const r = require;`,
      `const d = __dirname;`,
      `const f = process.getBuiltinModule('node:fs');`,
      `export const o = { process };`,
    ];
    for (const s of globals) expect(judgeText(s).join('\n'), s).toMatch(/Node global/);
    expect(judgeText(`/// <reference types="node" />\nexport {};`).join('\n')).toMatch(
      /triple-slash/,
    );
    expect(judgeText(`/// <reference path="../x.d.ts" />\nexport {};`).join('\n')).toMatch(
      /triple-slash/,
    );
  });

  test('reports a bare import that is not on the allow list', () => {
    expect(judgeText(`import { z } from 'zod';`).join('\n')).toMatch(/not allowed/);
    expect(judgeText(`export * from 'typescript';`).join('\n')).toMatch(/not allowed/);
    expect(judgeText(`import x from '/etc/passwd';`).join('\n')).toMatch(/not allowed/);
    expect(judgeText(`import x from 'file:///x.js';`).join('\n')).toMatch(/not allowed/);
    expect(judgeText(`import x from 'https://example.invalid/x.js';`).join('\n')).toMatch(
      /not allowed/,
    );
    expect(judgeText(`import { MAX_SESSIONS } from '@frapto/app-server-protocol';`)).toEqual([]);
    expect(judgeText(`import { x } from '@frapto/app-server-protocol/deep';`).join('\n')).toMatch(
      /not allowed/,
    );
  });

  test('does not flag what is not an import', () => {
    const fine = [
      `const s = "import fs from 'node:fs'";`,
      `// import fs from 'node:fs'`,
      `/* const p = process.env; require('fs') */`,
      `const o = { x: 1 }; export const y = o.process ?? o['Buffer'];`,
      `interface I { process: number; require(): void }`,
      `export const process_ = 1;`,
    ];
    for (const s of fine) expect(judgeText(s), s).toEqual([]);
  });

  describe('against a source tree on disk', () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });
    function tree(files: Record<string, string>): string {
      const root = mkdtempSync(join(tmpdir(), 'boundary-'));
      dirs.push(root);
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, 'src', name)), { recursive: true });
        writeFileSync(join(root, 'src', name), text);
      }
      return join(root, 'src');
    }

    test('protocol: a violation in any non-test file is found; a test file may use Node', () => {
      const clean = tree({
        'index.ts': `export * from './a';`,
        'a.ts': `export const a = 1;`,
        'a.test.ts': `import fs from 'node:fs'; fs;`,
      });
      expect(checkProtocolSources(clean)).toEqual([]);
      for (const [name, text, expected] of [
        ['deep/nested/b.ts', `import fs from 'node:fs';`, /Node module/],
        ['b.ts', `export const x = await import('zod');`, /not allowed/],
        ['b.mts', `const m = require('fs');`, /Node module/],
        ['b.js', `import 'node:os';`, /Node module/],
        [
          'b.ts',
          `import x from '../../agent-core/src/index';`,
          /does not resolve|leaves the package/,
        ],
        ['b.ts', `import './a.test';`, /test file/],
        ['b.ts', `import './missing';`, /does not resolve/],
        ['b.ts', `import { a } from 'some-package';`, /not allowed/],
      ] as const) {
        const root = tree({
          'index.ts': `export * from './a';`,
          'a.ts': `export const a = 1;`,
          'a.test.ts': `export const t = 1;`,
          [name]: text,
        });
        expect(checkProtocolSources(root).join('\n'), `${name}: ${text}`).toMatch(expected);
      }
    });

    test('protocol: a relative import that leaves the package is found even when the target exists', () => {
      const outer = mkdtempSync(join(tmpdir(), 'boundary-'));
      dirs.push(outer);
      mkdirSync(join(outer, 'other', 'src'), { recursive: true });
      mkdirSync(join(outer, 'pkg', 'src'), { recursive: true });
      writeFileSync(join(outer, 'other', 'src', 'x.ts'), 'export const x = 1;');
      writeFileSync(join(outer, 'pkg', 'src', 'index.ts'), `export * from '../../other/src/x';`);
      expect(checkProtocolSources(join(outer, 'pkg', 'src')).join('\n')).toMatch(
        /leaves the package/,
      );
    });

    test('client: a Node module anywhere on the path from index.ts is found, through any spelling and any depth', () => {
      const ok = tree({
        'index.ts': `export * from './a'; export type { T } from './types';`,
        'a.ts': `export { b } from './b.js';`,
        'b.ts': `import { MAX_SESSIONS } from '@frapto/app-server-protocol'; export const b = MAX_SESSIONS;`,
        'types.ts': `export type T = number;`,
        'node.ts': `import { spawn } from 'node:child_process'; export { spawn };`,
        'unreachable.ts': `import 'node:fs';`,
      });
      expect(checkClientMainEntry(ok)).toEqual([]);
      for (const [name, text] of [
        ['c.ts', `import { x } from 'node:fs';`],
        ['c.ts', `export const x = await import('node:fs');`],
        ['c.ts', `export const x = process.argv;`],
        ['c.ts', `import { x } from 'left-pad';`],
        ['c.ts', `export * from './node';`],
        ['c.ts', `export * from './node.js';`],
        ['c.ts', `import './sub';`],
      ] as const) {
        const files: Record<string, string> = {
          'index.ts': `export * from './a';`,
          'a.ts': `export * from './b';`,
          'b.ts': `export * from './c';`,
          'node.ts': `export {};`,
          'sub/index.ts': `import 'node:net';`,
          [name]: text,
        };
        const problems = checkClientMainEntry(tree(files));
        expect(problems.length, `${name}: ${text}`).toBeGreaterThan(0);
      }
    });

    test('client: a missing index.ts is a failure, not a pass', () => {
      expect(checkClientMainEntry(tree({ 'other.ts': 'export {};' }))).toEqual([
        'src/index.ts does not exist',
      ]);
    });
  });
});
