// SPDX-License-Identifier: Apache-2.0
// Pure helpers shared by check-cli-bundle.mjs, collect-cli-licenses.mjs and check-notice.mjs (import-safe: no side
// effects). They read what the bundler itself writes into apps/cli/dist/frapto.mjs: before every module it emits a
// comment line `// <path of the module, relative to apps/cli>`. That list is the bundle's own table of contents, so
// "which packages are in the bundle" is answered from the artifact, not from the manifest (which also holds dev-only
// and type-only packages). apps/cli/src/bundle.test.ts checks the list against the module ids the bundler reports.
import { builtinModules } from 'node:module';

const EXT = '(?:[cm]?[jt]sx?|json|wasm)';
// `// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/build/ink.js`, `// ../src/main.ts`,
// `// \0rolldown/runtime.js` (rolldown writes the two characters backslash and zero), `// __vite-optional-peer-dep:...`.
// A path without spaces that ends in a source extension, or one of the two virtual forms; ordinary comments have spaces.
const REGION = new RegExp(`^// ((?:\\\\0|__vite)\\S*|\\S+\\.${EXT})$`, 'gm');

/** Every module comment of a bundle: `{ path, index, line }`, in file order. */
export function moduleRegions(text) {
  const out = [];
  for (const m of text.matchAll(REGION)) {
    out.push({
      path: m[1],
      index: m.index,
      line: text.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}

/** The module a character offset belongs to (the last comment before it), or undefined before the first. */
export function regionAt(regions, index) {
  let found;
  for (const r of regions) {
    if (r.index > index) break;
    found = r;
  }
  return found;
}

const PNPM_DIR = /^((?:@[^@+/]+\+)?[^@/]+)@([^_(/]+)/;

/**
 * The third-party package a module path belongs to, or null for our own code and for virtual modules.
 * `version` comes from pnpm's directory name (`.pnpm/<name>@<version>_<peers>/node_modules/<name>/`) and is null for any
 * other layout: a caller that needs a version must then read the package's manifest, or refuse.
 */
export function packageOfModule(path) {
  const p = path.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const at = p.lastIndexOf(marker);
  if (at < 0) return null;
  const rest = p.slice(at + marker.length).split('/');
  const scoped = rest[0].startsWith('@');
  const name = scoped ? `${rest[0]}/${rest[1]}` : rest[0];
  if (!name || name === '.pnpm' || (scoped && !rest[1])) return null;
  const dir = p.slice(0, at + marker.length) + name;
  let version = null;
  const before = p.slice(0, at); // `.../.pnpm/<dir>` when this is pnpm's own layout
  const m = /(?:^|\/)\.pnpm\/([^/]+)$/.exec(before);
  if (m) {
    const parsed = PNPM_DIR.exec(m[1]);
    if (parsed && parsed[1].replace('+', '/') === name) version = parsed[2];
  }
  return { name, version, dir };
}

/** Third-party packages in a bundle, sorted by name and version: `{ name, version, dir, modules }`. */
export function thirdPartyPackages(text) {
  const byDir = new Map();
  for (const r of moduleRegions(text)) {
    const pkg = packageOfModule(r.path);
    if (!pkg) continue;
    const e = byDir.get(pkg.dir) ?? { ...pkg, modules: [] };
    e.modules.push(r.path);
    byDir.set(pkg.dir, e);
  }
  return [...byDir.values()].sort(
    (a, b) => cmp(a.name, b.name) || cmp(a.version ?? '', b.version ?? '') || cmp(a.dir, b.dir),
  );
}

export function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const SEPARATOR = '='.repeat(80);

/**
 * The packages named in a THIRD_PARTY_LICENSES.txt: each entry starts with a line of `=` followed by `<name>@<version>`.
 * Returns `{ name, version }` in file order.
 */
export function listedPackages(text) {
  const out = [];
  const re = new RegExp(`^${SEPARATOR}\\n((?:@[^/\\s@]+/)?[^@\\s/]+)@(\\S+)$`, 'gm');
  for (const m of text.matchAll(re)) out.push({ name: m[1], version: m[2] });
  return out;
}

const BUILTINS = new Set(builtinModules);

/** Is this import specifier a node built-in (`node:fs`, `fs`, `fs/promises`)? */
export function isBuiltin(spec) {
  return spec.startsWith('node:') || BUILTINS.has(spec);
}

/**
 * Every module specifier the bundle loads at run time that is not a node built-in: static `import` / `export from`
 * lines, `import("x")`, `require("x")` and `__require("x")` with a literal argument. Returns `{ spec, line, kind }`.
 */
export function externalImports(text) {
  const out = [];
  const lineOf = (index) => text.slice(0, index).split('\n').length;
  const add = (spec, index, kind) => {
    if (isBuiltin(spec)) return;
    out.push({ spec, line: lineOf(index), kind: /^\.{0,2}\//.test(spec) ? 'relative' : kind });
  };
  for (const m of text.matchAll(/^(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']/gm))
    add(m[1], m.index, 'static');
  for (const m of text.matchAll(/^import\s*["']([^"']+)["']/gm)) add(m[1], m.index, 'static');
  for (const m of text.matchAll(/(?<![\w$.])import\(\s*["']([^"']+)["']\s*\)/g))
    add(m[1], m.index, 'dynamic');
  for (const m of text.matchAll(/(?<![\w$.])(?:__)?require\(\s*["']([^"']+)["']\s*\)/g))
    add(m[1], m.index, 'require');
  return out;
}

/**
 * Sites of code built from a string at run time. Each has the pattern's id, the module it is in and its line.
 * Matches inside strings and comments are possible (the scan is textual, deliberately simple and over-inclusive): an
 * unexpected hit is a review item, never silently ignored.
 */
const DYNAMIC_CODE = [
  { id: 'eval-call', re: /(?<![\w$])eval\s*\(/g },
  { id: 'indirect-eval', re: /\(\s*0\s*,\s*eval\s*\)/g },
  { id: 'new-Function', re: /\bnew\s+Function\b/g },
  { id: 'Function-call', re: /(?<![\w$])Function\s*\(/g },
  { id: 'constructor-string', re: /\.constructor\s*\(\s*["'`]/g },
  { id: 'worker-eval', re: /\beval\s*:\s*(?:true|!0)/g },
  { id: 'vm-import', re: /(?:\bfrom\s*|(?:__)?require\(\s*|import\(\s*)["'](?:node:)?vm["']/g },
  { id: 'vm-call', re: /\bvm\.(?:runIn\w+|compileFunction)\b/g },
  { id: 'vm-script', re: /\bnew\s+(?:vm\.)?Script\s*\(/g },
  { id: 'data-import', re: /import\(\s*["'`]data:/g },
];

export function dynamicCodeSites(text, regions = moduleRegions(text)) {
  const out = [];
  for (const { id, re } of DYNAMIC_CODE) {
    for (const m of text.matchAll(re)) {
      const region = regionAt(regions, m.index);
      out.push({
        id,
        module: region?.path ?? '(before the first module)',
        line: text.slice(0, m.index).split('\n').length,
        index: m.index,
        snippet: text.slice(m.index, m.index + 60).split('\n')[0],
      });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}
