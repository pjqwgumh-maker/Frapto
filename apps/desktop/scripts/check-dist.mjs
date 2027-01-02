// SPDX-License-Identifier: Apache-2.0
// Fails when the built WebView bundle contains Node-only code: a `node:` import, `Buffer.` or
// `process.env`. The WebView cannot run any of them, and the ESLint boundary only sees our own
// source, not what a dependency drags in. It also fails a bundle that still holds the web-mode form for
// typing in a relay address and token (manualSource.ts): that is for development and E2E builds only, and
// `--web-mode` says this is such a build.
// Usage: node apps/desktop/scripts/check-dist.mjs <dist-dir> [--web-mode]
// Exit: 0 clean, 1 forbidden text found, 2 unusable input (no directory, no built JS, unknown flag).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** What must not appear in shipped JS. Each pattern stands alone so the report names the rule. */
const FORBIDDEN = [
  // A module specifier is always a string literal; a bare `node:` is also an object key (react-dom has {node:n}).
  { name: 'node: import', re: /["'`]node:[a-z][\w/]*["'`]/ },
  { name: 'Buffer.', re: /(?<![\w$])Buffer\./ },
  { name: 'process.env', re: /(?<![\w$])process\.env(?![\w$])/ },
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
