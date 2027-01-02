// SPDX-License-Identifier: Apache-2.0
// Fails when the built WebView bundle contains Node-only code: a `node:` or bare builtin import, `Buffer`,
// `process.env` or any other `process` member, `require(`. The WebView cannot run any of them, and the ESLint boundary only sees our own
// source, not what a dependency drags in. It also fails a bundle that still holds the web-mode form for
// typing in a relay address and token (manualSource.ts): that is for development and E2E builds only, and
// `--web-mode` says this is such a build.
// Usage: node apps/desktop/scripts/check-dist.mjs <dist-dir> [--web-mode]
// Exit: 0 clean, 1 forbidden text found, 2 unusable input (no directory, no built JS, unknown flag).
import { builtinModules } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Every Node builtin, with and without the `node:` prefix and with sub-paths (`fs/promises`).
const BUILTINS = builtinModules
  .filter((m) => !m.startsWith('_'))
  .map((m) => m.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&'))
  .join('|');
const Q = '["\'`]';

/** What must not appear in shipped JS. Each pattern stands alone so the report names the rule. */
const FORBIDDEN = [
  // A module specifier is always a string literal; a bare `node:` is also an object key (react-dom has {node:n}).
  { name: 'node: import', re: /["'`]node:[a-z][\w/]*["'`]/ },
  // An `import`/`require` whose specifier is a builtin without the prefix. A bundler resolves or stubs every
  // other specifier, so such a string left in a chunk means Node code reached the WebView.
  {
    name: 'bare builtin import',
    re: new RegExp(
      `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|(?<![\\w$.])require\\s*\\(\\s*)${Q}(?:${BUILTINS})${Q}`,
    ),
  },
  // Vite 8 (rolldown) replaces an unbundlable builtin by an empty module and leaves no marker in the output;
  // the build itself is stopped by `noNodeBuiltins` in vite.config.ts. These two are what older Vite
  // versions and the dev server leave behind, kept so a change of bundler cannot quietly lose the check.
  { name: 'Vite browser-external stub', re: /__vite-browser-external/ },
  { name: 'externalized-for-browser text', re: /externalized for browser compatibility/ },
  // `Buffer.from`, `new Buffer(`, `typeof Buffer`, `globalThis.Buffer`. Not `MyBuffer` or `BufferSource`.
  {
    name: 'Buffer (global)',
    re: /(?<![\w$])Buffer\.|new\s+Buffer\s*\(|typeof\s+Buffer(?![\w$])|globalThis\.Buffer(?![\w$])/,
  },
  { name: 'process.env', re: /(?<![\w$.])process\.env(?![\w$])/ },
  // Any member of `process` (`process.platform`, `process.cwd()`, `process.on`, `process.binding`...). A browser
  // has no `process`; `process.env.NODE_ENV` is replaced by Vite and the rule above catches a leftover. Not
  // `unprocess.x`, `a.process.x` or `process:`/`process(` (a function or key named process). `process.emit` is
  // exempt: react-dom reads it behind `typeof process=="object"` (reportError), so it is in every React bundle.
  { name: 'process (Node-only member)', re: /(?<![\w$.])process\.(?!emit(?![\w$]))[A-Za-z_$]/ },
  // The Node entry of the app-server client and the agent-core shell internals are Node code. A bundler
  // resolves the specifier away, so the only trace of a leaked one is its text (e.g. a source-map comment or
  // a string left by an external), and the child_process import it drags in (covered by the rules above).
  {
    name: 'Node-only Frapto entry',
    re: /@frapto\/app-server-client\/node(?![\w$-])|@frapto\/agent-core\/shell\//,
  },
  // `require(...)`, `require.resolve(...)`: CommonJS does not exist in the WebView. Not `x.require(` or
  // `myrequire(`. A string that spells `require(` is flagged too (fail closed; a regex cannot tell).
  { name: 'require(', re: /(?<![\w$.])require(?:\.resolve)?\s*\(/ },
  // MANUAL_SOURCE_MARK in src/app/connection/manualSource.ts. Present only if the form was compiled in.
  {
    name: 'web-mode manual connection form',
    re: /frapto:web-mode-manual-connection/,
    webMode: true,
  },
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(js|mjs|cjs)$/.test(name)) yield p;
  }
}

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const unknown = flags.filter((f) => f !== '--web-mode');
const webMode = flags.includes('--web-mode');
const dir = args.find((a) => !a.startsWith('--'));
if (!dir || unknown.length > 0) {
  console.error('usage: check-dist.mjs <dist-dir> [--web-mode]');
  process.exit(2);
}
if (!existsSync(dir) || !statSync(dir).isDirectory()) {
  console.error(`not a directory: ${dir}`);
  process.exit(2);
}
let files = 0;
const hits = [];
for (const f of walk(dir)) {
  files++;
  const text = readFileSync(f, 'utf8');
  for (const { name, re, webMode: form } of FORBIDDEN) {
    if (form && webMode) continue;
    if (re.test(text)) hits.push(`${f}: contains ${name}`);
  }
}
if (files === 0) {
  console.error(`no built JS under ${dir}: build first`);
  process.exit(2);
}
if (hits.length > 0) {
  console.error(`Node-only code in the WebView bundle:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`ok: no Node-only code in ${files} built JS files`);
