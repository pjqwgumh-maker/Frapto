// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-no-gallery.mjs', import.meta.url));

function dist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'no-gallery-'));
  mkdirSync(join(dir, 'assets'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });

test('passes for a bundle without the gallery', () => {
  const r = run(dist({ 'assets/index-1.js': 'console.log("app")' }));
  assert.equal(r.status, 0, r.stderr);
});

test('fails when the gallery sample data is in a chunk', () => {
  const r = run(dist({ 'assets/gallery-1.js': 'const u="https://api.example.test/v1"' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gallery-1\.js/);
});

test('fails when the gallery lede is in a chunk', () => {
  const r = run(dist({ 'assets/index-1.js': 'lede:"Every state of every primitive, set in"' }));
  assert.equal(r.status, 1);
});

test('fails when the Desktop ledger gallery is in a chunk', () => {
  const r = run(dist({ 'assets/gallery-2.js': 'n={"data-gallery":"frapto:ledger-gallery"}' }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gallery-2\.js/);
});

test('refuses an empty directory instead of passing', () => {
  const r = run(dist({}));
  assert.equal(r.status, 2);
});
