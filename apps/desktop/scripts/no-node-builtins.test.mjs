// SPDX-License-Identifier: Apache-2.0
// Review I1. Vite 8 does not fail when code imports a Node builtin: it swaps in an empty module and only
// prints a warning, so the bundle holds no `node:` string for check-dist to find. vite.config.ts therefore
// stops the build itself (`noNodeBuiltins`). This builds a tiny probe app, outside the repo and removed
// afterwards, with and without that plugin.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));
const vite = join(app, 'node_modules', 'vite', 'bin', 'vite.js');
const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function probe(importLine) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-probe-'));
  made.push(root);
  writeFileSync(
    join(root, 'index.html'),
    '<html><body><script type="module" src="./m.js"></script></body></html>',
  );
  writeFileSync(join(root, 'm.js'), `${importLine}\nconsole.log(typeof x);\n`);
  return root;
}
function build(root, withConfig) {
  const out = join(root, 'out');
  const args = [vite, 'build', root, '--outDir', out, '--emptyOutDir'];
  if (withConfig) args.push('--config', join(app, 'vite.config.ts'));
  else args.push('--configLoader', 'native', '--config', join(root, 'none.config.mjs'));
  if (!withConfig) writeFileSync(join(root, 'none.config.mjs'), 'export default {};');
  return spawnSync(process.execPath, args, { cwd: app, encoding: 'utf8' });
}

const BUILTIN_IMPORTS = [
  "import x from 'node:fs';",
  "import * as x from 'node:http';",
  "import x from 'crypto';",
  "import { readFileSync as x } from 'fs';",
  "import x from 'child_process';",
  "const x = await import('node:path');",
];

test('without the guard Vite builds a Node import silently (why the guard exists)', () => {
  const r = build(probe(BUILTIN_IMPORTS[0]), false);
  assert.equal(r.status, 0, r.stderr);
});

test('the app build fails on every Node builtin import, prefixed or bare', () => {
  for (const line of BUILTIN_IMPORTS) {
    const r = build(probe(line), true);
    assert.notEqual(r.status, 0, `should fail: ${line}`);
    assert.match(r.stderr + r.stdout, /Node builtin/, line);
  }
});

test('the app build still passes a probe that imports only a relative file', () => {
  const root = probe("import x from './dep.js';");
  writeFileSync(join(root, 'dep.js'), 'export default 1;');
  const r = build(root, true);
  assert.equal(r.status, 0, r.stderr);
});
