// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-notice.mjs', import.meta.url));

// every scratch directory of this file, removed when the run ends (they used to be left in the temp directory)
const made = [];
process.on('exit', () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const scratch = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};

function run(css, notice, extra = [], cssRel = 'out.css') {
  const dir = scratch('check-notice-');
  const cssPath = join(dir, cssRel);
  mkdirSync(dirname(cssPath), { recursive: true });
  const noticePath = join(dir, 'NOTICE');
  writeFileSync(cssPath, css);
  writeFileSync(noticePath, notice);
  const r = spawnSync(process.execPath, [script, cssPath, '--notice', noticePath, ...extra], {
    encoding: 'utf8',
  });
  r.dir = dir;
  return r;
}

test('fails when a bundled font family is missing from NOTICE', () => {
  const r = run('@font-face{font-family:"Foo Sans";src:url(a.woff2)}', 'Bar Mono\n');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Foo Sans/);
});

test('passes when every family is listed', () => {
  const css =
    '@font-face{font-family:"Foo Sans";src:url(a.woff2)}@font-face{font-family:Bar Mono;src:url(b.woff2)}';
  const r = run(css, 'Foo Sans (OFL-1.1)\nBar Mono (OFL-1.1)\n');
  assert.equal(r.status, 0, r.stderr);
});

test('ignores system font stacks in font-family declarations outside @font-face', () => {
  const css =
    'body{font-family:"Hiragino Sans","Yu Gothic UI",sans-serif}@font-face{font-family:"Foo Sans";src:url(a.woff2)}';
  const r = run(css, 'Foo Sans\n');
  assert.equal(r.status, 0, r.stderr);
});

test('glob ** matches zero or more directories (dist/a/b/x.css)', () => {
  const dir = scratch('check-notice-glob-');
  const noticePath = join(dir, 'NOTICE');
  writeFileSync(noticePath, 'Bar\n');
  for (const rel of ['x.css', 'a/x.css', 'a/b/x.css']) {
    mkdirSync(dirname(join(dir, 'dist', rel)), { recursive: true });
    writeFileSync(join(dir, 'dist', rel), '@font-face{font-family:"Foo Sans"}');
  }
  const r = spawnSync(
    process.execPath,
    [script, join(dir, 'dist/**/*.css'), '--notice', noticePath],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 1);
  assert.equal((r.stderr.match(/Foo Sans/g) ?? []).length, 3, r.stderr);
});

test('--require-match fails when nothing matches; default is lenient', () => {
  const dir = scratch('check-notice-none-');
  const noticePath = join(dir, 'NOTICE');
  writeFileSync(noticePath, 'x\n');
  const args = [script, join(dir, 'dist/**/*.css'), '--notice', noticePath];
  assert.equal(spawnSync(process.execPath, args).status, 0);
  assert.equal(spawnSync(process.execPath, [...args, '--require-match']).status, 1);
});

test('ignores @font-face inside CSS comments', () => {
  const r = run('/* @font-face{font-family:"Ghost"} */', 'Foo\n');
  assert.equal(r.status, 0, r.stderr);
});

// --- the CLI bundle: every third-party package it contains must be named in NOTICE ---------------------------------

function runBundle(bundleText, notice, extra = []) {
  const dir = scratch('check-notice-cli-');
  const bundlePath = join(dir, 'frapto.mjs');
  const noticePath = join(dir, 'NOTICE');
  if (bundleText !== undefined) writeFileSync(bundlePath, bundleText);
  writeFileSync(noticePath, notice);
  const r = spawnSync(
    process.execPath,
    [script, '--cli-bundle', bundlePath, '--notice', noticePath, ...extra],
    { encoding: 'utf8' },
  );
  r.dir = dir;
  return r;
}
const INK_REGION =
  '// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/build/ink.js\nconst a = 1;\n';
const CHALK_REGION =
  '// ../../node_modules/.pnpm/chalk@6.0.1/node_modules/chalk/source/index.js\nconst b = 1;\n';

test('--cli-bundle fails when a bundled package is missing from NOTICE', () => {
  const r = runBundle(INK_REGION + CHALK_REGION, 'Frapto\nink 8.0.0 (MIT)\n');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chalk 6\.0\.1/);
  assert.doesNotMatch(r.stderr, /ink 8\.0\.0/);
});

test('--cli-bundle fails when only another version of the package is in NOTICE', () => {
  const r = runBundle(INK_REGION, 'Frapto\nink 7.0.0 (MIT)\n');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ink 8\.0\.0/);
});

test('--cli-bundle passes when every bundled package is listed, first-party modules need no entry', () => {
  const bundle =
    INK_REGION + CHALK_REGION + '// ../../packages/agent-core/src/loop.ts\nconst c = 1;\n';
  const r = runBundle(bundle, 'Frapto\nink 8.0.0 (MIT)\nchalk 6.0.1 (MIT)\n');
  assert.equal(r.status, 0, r.stderr);
});

test('--cli-bundle fails when the bundle is missing or names no package at all', () => {
  assert.equal(runBundle(undefined, 'Frapto\n').status, 1);
  const none = runBundle('console.log(1);\n', 'Frapto\n');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no third-party package/);
});
