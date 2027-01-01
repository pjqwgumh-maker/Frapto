// SPDX-License-Identifier: Apache-2.0
// Fails when the built WebView bundle contains Node-only code: a `node:` import, `Buffer.` or
// `process.env`. The WebView cannot run any of them, and the ESLint boundary only sees our own
// source, not what a dependency drags in. Usage: node apps/desktop/scripts/check-dist.mjs <dist-dir>
// Exit: 0 clean, 1 forbidden text found, 2 unusable input (no directory, no built JS).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** What must not appear in shipped JS. Each pattern stands alone so the report names the rule. */
const FORBIDDEN = [
  // A module specifier is always a string literal; a bare `node:` is also an object key (react-dom has {node:n}).
  { name: 'node: import', re: /["'`]node:[a-z][\w/]*["'`]/ },
  { name: 'Buffer.', re: /(?<![\w$])Buffer\./ },
  { name: 'process.env', re: /(?<![\w$])process\.env(?![\w$])/ },
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(js|mjs|cjs)$/.test(name)) yield p;
  }
}

const dir = process.argv[2];
if (!dir) {
  console.error('usage: check-dist.mjs <dist-dir>');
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
  for (const { name, re } of FORBIDDEN) if (re.test(text)) hits.push(`${f}: contains ${name}`);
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
