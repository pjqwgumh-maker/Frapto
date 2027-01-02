// SPDX-License-Identifier: Apache-2.0
// The typed-in connection form (manualSource.ts) is for development and E2E only. A production build (no
// VITE_WEB_MODE) must not contain it, and a web-mode build must, so that the first check is not vacuous.
// This builds the real app twice with Vite into temporary directories, which it removes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));
const vite = join(app, 'node_modules', 'vite', 'bin', 'vite.js');
const checkDist = join(app, 'scripts', 'check-dist.mjs');
const MARK = 'frapto:web-mode-manual-connection';
const made = [];

after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function build(webMode) {
  const out = mkdtempSync(join(tmpdir(), 'desktop-webmode-'));
  made.push(out);
  const env = { ...process.env };
  delete env.VITE_WEB_MODE;
  if (webMode) env.VITE_WEB_MODE = '1';
  const r = spawnSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir'], {
    cwd: app,
    env,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `vite build failed:\n${r.stdout}\n${r.stderr}`);
  return out;
}

function js(dir) {
  const assets = join(dir, 'assets');
  assert.ok(existsSync(assets), 'the build wrote assets');
  return readdirSync(assets)
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(assets, f), 'utf8'))
    .join('\n');
}

test('manualSource is absent from the production bundle and present in a web-mode bundle', () => {
  assert.ok(existsSync(vite), 'vite is installed for apps/desktop');
  const prod = js(build(false));
  const web = js(build(true));
  // The connection layer is really in both bundles (else "absent" would prove nothing).
  for (const text of [prod, web]) {
    assert.match(text, /relay_connection/);
    assert.match(text, /relay_start/);
  }
  assert.ok(!prod.includes(MARK), 'production bundle has no manual connection form');
  assert.ok(web.includes(MARK), 'web-mode bundle has it');
  // Nor anything else that only the form has: its refusal code for an empty token.
  assert.doesNotMatch(prod, /reason:\s*["']token["']/);
});

test('check-dist passes the production build and fails it when the form is present without --web-mode', () => {
  const run = (dir, ...flags) =>
    spawnSync(process.execPath, [checkDist, dir, ...flags], { encoding: 'utf8' });
  const prod = build(false);
  assert.equal(run(prod).status, 0, run(prod).stderr);
  const web = build(true);
  const strict = run(web);
  assert.equal(strict.status, 1, 'the web-mode build is not acceptable as a production bundle');
  assert.match(strict.stderr, /web-mode/);
  assert.equal(run(web, '--web-mode').status, 0);
});
