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
//
// TWO LAYERS. The authoritative one is the TYPE system: tsconfig.json of both packages has `types: []` and leaves out
// the tests (and, in the client, src/node.ts), so `tsc` fails on any Node global (`process`, `Buffer`, `require`,
// `setImmediate`, `global`, `module`, `globalThis.process`, `globalThis['process']`, `import.meta.dirname`, ...)
// in the code that runs in a browser; `tsconfig.test.json` / `tsconfig.node.json` (Node types) cover the rest, and
// `pnpm typecheck` runs both. This file's reading of the syntax tree is the SECOND layer: it names the module and
// the global it found, and catches what a type error would say less clearly.
// KNOWN LIMITS of the syntax layer (lint level, not a proof): a computed access (`globalThis[name]`,
// `Reflect.get(globalThis, 'proc' + 'ess')`), `new Function('return process')()` and `eval` are not seen here (the
// first is a type error under `strict`; the others are not). The bundle-level check of Task 15 (scan the built
// frapto.mjs / the Desktop bundle for Node access from these packages) is the backstop for those.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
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
const NODE_GLOBALS = new Set([
  'process',
  'Buffer',
  'require',
  '__dirname',
  '__filename',
  'global',
  'module',
  'exports',
  'setImmediate',
  'clearImmediate',
]);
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
    } else if (
      ts.isPropertyAccessExpression(n) &&
      ts.isMetaProperty(n.expression) &&
      n.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      (n.name.text === 'dirname' || n.name.text === 'filename')
    ) {
      out.push({ kind: 'node-global', spec: `import.meta.${n.name.text}`, line: line(n) });
    } else if (
      (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === 'globalThis'
    ) {
      // `globalThis.process`, `globalThis['process']`: a Node global spelled as a property of the global object
      const key = ts.isPropertyAccessExpression(n) ? n.name.text : plain(n.argumentExpression);
      if (key !== null && NODE_GLOBALS.has(key))
        out.push({ kind: 'node-global', spec: `globalThis.${key}`, line: line(n) });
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

/** A symbolic link under `src` can point at code that this scan does not walk: none is allowed. */
function symlinksUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) out.push(`${relative(dir, p)} is a symbolic link`);
    else if (e.isDirectory()) out.push(...symlinksUnder(p).map((m) => `${e.name}/${m}`));
  }
  return out;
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
  return [
    ...symlinksUnder(srcRoot),
    ...sourceFiles(srcRoot)
      .filter((f) => !TEST_FILE.test(f))
      .flatMap((f) => scan(f, ctx).problems),
  ];
}

/** Everything reachable from src/index.ts, never entering src/node.ts (reaching it is itself a violation). */
function checkClientMainEntry(srcRoot: string): string[] {
  const ctx: Context = { srcRoot, allowBare: ['@frapto/app-server-protocol'] };
  const entry = join(srcRoot, 'index.ts');
  const nodeEntry = join(srcRoot, 'node.ts');
  const problems: string[] = [];
  if (!isFile(entry)) return ['src/index.ts does not exist'];
  problems.push(...symlinksUnder(srcRoot));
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

  test('the client depends on the protocol package and, for the Node entry only, on the mark file of agent-core', () => {
    const m = manifest(clientDir);
    // `src/node.ts` re-exports `sweepOrphans` from `@frapto/agent-core/shell/marker` (a file that imports only `node:`
    // modules). The browser-safe main entry must never reach agent-core: checked right below.
    expect(m['dependencies']).toEqual({
      '@frapto/agent-core': 'workspace:*',
      '@frapto/app-server-protocol': 'workspace:*',
    });
    const offenders = sourceFiles(join(clientDir, 'src'))
      .filter((f) => !TEST_FILE.test(f) && relative(clientDir, f) !== join('src', 'node.ts'))
      .filter((f) => readFileSync(f, 'utf8').includes('@frapto/agent-core'));
    expect(offenders).toEqual([]);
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

  test('the limits are consistent with each other (the relations, not only the values)', () => {
    const L = limits;
    // an unescaped text of the largest legal size, plus a generous envelope, fits the input line
    const ENVELOPE = 64 * 1024;
    expect(L.MAX_SEND_TEXT_BYTES + ENVELOPE).toBeLessThanOrEqual(L.MAX_LINE_BYTES_IN);
    // JSON escaping can multiply a byte by 6 (a control character becomes \u00XX): for such a text the line limit binds
    // first, and `limits.ts` must say that the text limit counts bytes BEFORE escaping (the line limit still applies)
    const WORST_ESCAPE = 6;
    expect(L.MAX_SEND_TEXT_BYTES * WORST_ESCAPE).toBeGreaterThan(L.MAX_LINE_BYTES_IN);
    const doc = readFileSync(join(protocolDir, 'src', 'limits.ts'), 'utf8').split(/\r?\n/);
    const at = doc.findIndex((l) => l.startsWith('export const MAX_SEND_TEXT_BYTES'));
    const comment = doc.slice(Math.max(0, at - 6), at).join(' ');
    expect(comment).toMatch(/before (JSON )?escaping/i);
    expect(comment).toMatch(/MAX_LINE_BYTES_IN/);
    // the server can queue at least one maximal line, and a delta chunk is small against a line
    expect(L.MAX_QUEUE_BYTES).toBeGreaterThanOrEqual(L.MAX_LINE_BYTES_OUT);
    expect(L.MAX_DELTA_CHUNK_BYTES * 16).toBeLessThanOrEqual(L.MAX_LINE_BYTES_OUT);
    // a delta chunk (escaped up to 6x) still fits one output line with room for the envelope
    expect(L.MAX_DELTA_CHUNK_BYTES * WORST_ESCAPE + ENVELOPE).toBeLessThanOrEqual(
      L.MAX_LINE_BYTES_OUT,
    );
    // output lines are allowed to be larger than input lines (results and replays), never smaller
    expect(L.MAX_LINE_BYTES_OUT).toBeGreaterThanOrEqual(L.MAX_LINE_BYTES_IN);
    // fewer approvals may wait than requests may be in flight; the approval wait is longer than a request wait
    expect(L.MAX_PENDING_SERVER_REQUESTS).toBeLessThanOrEqual(L.MAX_INFLIGHT_REQUESTS);
    expect(L.DEFAULT_APPROVAL_TIMEOUT_MS).toBeGreaterThan(L.DEFAULT_REQUEST_TIMEOUT_MS);
    // one more than the error budget must be reachable by a burst of requests in flight, not the other way round
    expect(L.MAX_CONSECUTIVE_PROTOCOL_ERRORS).toBeGreaterThanOrEqual(L.MAX_INFLIGHT_REQUESTS);
    // a legal request id is a short string, far below any line
    expect(L.MAX_ID_LENGTH).toBeLessThan(L.MAX_DELTA_CHUNK_BYTES);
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

describe('agent-core and the protocol package (the MCP client)', () => {
  const coreDir = resolve(protocolDir, '..', 'agent-core');
  const importedNames = (): Set<string> => {
    const names = new Set<string>();
    for (const f of sourceFiles(join(coreDir, 'src')).filter((x) => !TEST_FILE.test(x))) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(
        /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'@frapto\/app-server-protocol'/g,
      )) {
        for (const part of (m[1] ?? '').split(',')) {
          const n = part
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/)[0]
            ?.trim();
          if (n) names.add(n);
        }
      }
      // no other way of reaching the package (a star import, a default import, a deep path, a dynamic import)
      expect(text, relative(coreDir, f)).not.toMatch(
        /@frapto\/app-server-protocol\/|import\s+\*\s+as\s+\w+\s+from\s+'@frapto\/app-server-protocol'|import\s*\(\s*['"]@frapto\/app-server-protocol/,
      );
    }
    return names;
  };

  test('agent-core imports only LineSplitter (and its event type), FrameWriter and the limits from the protocol package', () => {
    const allowed = (n: string): boolean =>
      n === 'LineSplitter' ||
      n === 'LineEvent' ||
      n === 'FrameWriter' ||
      /^[A-Z][A-Z0-9_]+$/.test(n);
    const names = importedNames();
    expect([...names].filter((n) => !allowed(n))).toEqual([]);
    expect(names.has('LineSplitter')).toBe(true); // the scan is not vacuous
    expect(manifest(coreDir)['dependencies']).toMatchObject({
      '@frapto/app-server-protocol': 'workspace:*',
    });
  });

  test('app-server-client reaches agent-core only through its Node entry (the mark file), never through the main entry', () => {
    // Desktop imports the client; the `mcp/` and `shell/` code of agent-core is Node only and must stay out of it.
    const files = sourceFiles(join(clientDir, 'src')).filter((f) => !TEST_FILE.test(f));
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      const uses = text.match(/@frapto\/agent-core[^'"]*/g) ?? [];
      if (relative(clientDir, f) === join('src', 'node.ts'))
        expect([...new Set(uses)], f).toEqual(['@frapto/agent-core/shell/marker']);
      else expect(uses, f).toEqual([]);
    }
  });
});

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
      `const p = globalThis.process.env;`,
      `const p = globalThis['process'];`,
      `const p = globalThis["Buffer"];`,
      `const g = global.process;`,
      `setImmediate(() => 1);`,
      `clearImmediate(x);`,
      `module.exports = 1;`,
      `exports.x = 1;`,
      `const d = import.meta.dirname;`,
      `const d = import.meta.filename;`,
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
      `const u = import.meta.url; const e = import.meta.env;`,
      `const o = { setImmediate: 1, module: 2 }; export const x = o.setImmediate + o.module;`,
      `export const t = globalThis.setTimeout; export const f = globalThis['fetch'];`,
      `const s = "globalThis.process";`,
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

    test('a symbolic link under src is a violation, in the protocol package and in the client', () => {
      for (const check of [checkProtocolSources, checkClientMainEntry]) {
        const root = tree({ 'index.ts': `export {};`, 'real/x.ts': `export const x = 1;` });
        symlinkSync(join(root, 'real'), join(root, 'linked'), 'dir');
        expect(check(root).join('\n'), check.name).toMatch(/linked is a symbolic link/);
        const nested = tree({ 'index.ts': `export {};`, 'real/x.ts': `export const x = 1;` });
        symlinkSync(join(nested, 'real', 'x.ts'), join(nested, 'real', 'y.ts'));
        expect(check(nested).join('\n'), check.name).toMatch(/real\/y\.ts is a symbolic link/);
      }
    });

    test('client: a missing index.ts is a failure, not a pass', () => {
      expect(checkClientMainEntry(tree({ 'other.ts': 'export {};' }))).toEqual([
        'src/index.ts does not exist',
      ]);
    });
  });
});

// ---------- the type-level guard (the authoritative layer) ----------

interface Project {
  options: ts.CompilerOptions;
  files: string[];
}
function project(dir: string, config: string): Project {
  const raw = ts.readConfigFile(join(dir, config), ts.sys.readFile);
  expect(raw.error, `${config} is readable`).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, dir);
  expect(parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, '\n'))).toEqual(
    [],
  );
  return { options: parsed.options, files: parsed.fileNames.map((f) => relative(dir, f)).sort() };
}

/**
 * What `tsc` says about each text when it is compiled with the options of `p` (throwaway files, the real settings),
 * one list of messages per text. One program for all of them: the standard library is parsed once.
 */
function compile(p: Project, texts: readonly string[]): string[][] {
  const root = mkdtempSync(join(tmpdir(), 'boundary-tsc-'));
  try {
    const files = texts.map((text, i) => {
      const file = join(root, `planted${i}.ts`);
      writeFileSync(file, text);
      return file;
    });
    const program = ts.createProgram(files, { ...p.options, noEmit: true });
    return files.map((f) => {
      const sf = program.getSourceFile(f);
      return ts
        .getPreEmitDiagnostics(program, sf)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Every spelling of "a Node thing", including the ones the syntax layer cannot see. Each must be a compile error in
// the browser-safe projects and compile fine where Node types are on (so the test proves the OPTIONS are what rejects it).
const NODE_SPELLINGS = [
  `export const a = process.env;`,
  `export const a = globalThis.process.env;`,
  `export const a = globalThis['process'];`,
  `export const a = global.process;`,
  `export const a = Buffer.from('x');`,
  `export const a = require('node:fs');`,
  `export const a = __dirname;`,
  `export const a = __filename;`,
  `setImmediate(() => 1);`,
  `clearImmediate(1 as never);`,
  `export const a = module.exports;`,
  `export const a = import.meta.dirname;`,
  `export const a = import.meta.filename;`,
  `export const a: NodeJS.Timeout | undefined = undefined;`,
];

describe('the type-level guard', () => {
  test('the browser-safe projects have no Node types, and leave out tests and the Node-only entry', () => {
    const protocol = project(protocolDir, 'tsconfig.json');
    expect(protocol.options.types).toEqual([]);
    expect(protocol.files).toContain('src/limits.ts');
    expect(protocol.files).toContain('src/index.ts');
    expect(protocol.files.filter((f) => TEST_FILE.test(f))).toEqual([]);

    const client = project(clientDir, 'tsconfig.json');
    expect(client.options.types).toEqual([]);
    expect(client.files).toContain('src/index.ts');
    expect(client.files).not.toContain('src/node.ts');
    expect(client.files.filter((f) => TEST_FILE.test(f))).toEqual([]);
  });

  test('the Node projects cover what the browser-safe ones leave out, with Node types', () => {
    const protocol = project(protocolDir, 'tsconfig.test.json');
    expect(protocol.options.types).toEqual(['node']);
    expect(protocol.files).toContain('src/boundary.test.ts');
    expect(protocol.files).toContain('src/index.ts');

    const client = project(clientDir, 'tsconfig.node.json');
    expect(client.options.types).toEqual(['node']);
    expect(client.files).toContain('src/node.ts');
  });

  test('typecheck runs every project', () => {
    for (const [dir, configs] of [
      [protocolDir, ['tsconfig.json', 'tsconfig.test.json']],
      [clientDir, ['tsconfig.json', 'tsconfig.node.json']],
    ] as const) {
      const script = (manifest(dir)['scripts'] as Record<string, string>)['typecheck'] ?? '';
      for (const c of configs) expect(script, `${dir}: ${c}`).toContain(`-p ${c}`);
    }
  });

  test(
    'every spelling of a Node global is a compile error in both browser-safe projects, and fine with Node types',
    { timeout: 60_000 },
    () => {
      const browserSafe = [
        project(protocolDir, 'tsconfig.json'),
        project(clientDir, 'tsconfig.json'),
      ];
      const withNode = project(protocolDir, 'tsconfig.test.json');
      const accepted = compile(withNode, NODE_SPELLINGS);
      const rejected = browserSafe.map((p) => compile(p, NODE_SPELLINGS));
      NODE_SPELLINGS.forEach((text, i) => {
        for (const r of rejected) expect(r[i]!.length, text).toBeGreaterThan(0);
        expect(accepted[i], `with Node types: ${text}`).toEqual([]);
      });
      // the guard is not simply "everything fails": ordinary browser code compiles
      for (const p of browserSafe) {
        expect(
          compile(p, [
            `export const t = setTimeout(() => 1, 1); export const u = new URL('http://x');`,
          ]),
        ).toEqual([[]]);
      }
    },
  );
});
