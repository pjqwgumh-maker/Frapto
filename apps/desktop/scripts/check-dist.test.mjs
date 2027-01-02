// SPDX-License-Identifier: Apache-2.0
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-dist.mjs', import.meta.url));
const made = [];

function dist(files) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-dist-'));
  made.push(dir);
  mkdirSync(join(dir, 'assets'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });

after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test('check-dist accepts a clean bundle', () => {
  const r = run(
    dist({ 'assets/index-1.js': 'const a=1;export{a}', 'index.html': '<html></html>' }),
  );
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist rejects a bundle containing node: imports', () => {
  for (const src of [
    'import fs from"node:fs";fs.x()',
    'const h=await import("node:http")',
    "const p=require('node:path')",
  ]) {
    const r = run(dist({ 'assets/index-1.js': src }));
    assert.equal(r.status, 1, src);
    assert.match(r.stderr, /index-1\.js/);
    assert.match(r.stderr, /node:/);
  }
});

test('check-dist rejects Buffer and process.env in a chunk', () => {
  const buf = run(dist({ 'assets/a.js': 'const b=Buffer.from("x")' }));
  assert.equal(buf.status, 1);
  assert.match(buf.stderr, /Buffer\./);
  const env = run(dist({ 'assets/a.mjs': 'const k=process.env.HOME' }));
  assert.equal(env.status, 1);
  assert.match(env.stderr, /process\.env/);
});

test('check-dist looks in nested directories and every JS extension', () => {
  const dir = dist({});
  mkdirSync(join(dir, 'assets', 'deep'));
  writeFileSync(join(dir, 'assets', 'deep', 'chunk.mjs'), 'import"node:os"');
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chunk\.mjs/);
});

test('check-dist does not flag words that merely contain the scanned names', () => {
  const r = run(
    dist({
      'assets/a.js':
        'const MyBuffer=1;const unprocess={env:1};const s="a node: b";export{MyBuffer,unprocess,s}',
    }),
  );
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist does not flag an object key named node (react-dom emits {node:n,offset:t})', () => {
  const r = run(dist({ 'assets/a.js': 'function f(n,t){return{node:n,offset:t}}export{f}' }));
  assert.equal(r.status, 0, r.stderr);
});

test('check-dist refuses an empty or missing directory instead of passing', () => {
  assert.equal(run(dist({})).status, 2);
  assert.equal(run(join(tmpdir(), 'desktop-dist-does-not-exist')).status, 2);
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});

const MARK = 'frapto:web-mode-manual-connection';

test('check-dist rejects a bundle that still holds the web-mode manual connection form', () => {
  const dir = dist({ 'assets/a.js': `const m="${MARK}";export{m}` });
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /web-mode/);
  assert.match(r.stderr, /a\.js/);
});

test('check-dist --web-mode allows the form (the E2E build) but still rejects Node-only code', () => {
  const ok = spawnSync(
    process.execPath,
    [script, dist({ 'assets/a.js': `const m="${MARK}"` }), '--web-mode'],
    { encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const bad = spawnSync(
    process.execPath,
    [script, dist({ 'assets/a.js': `const m="${MARK}";import"node:fs"` }), '--web-mode'],
    { encoding: 'utf8' },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /node:/);
  // The flag is the only way: an unknown flag is refused, not ignored.
  const unknown = spawnSync(process.execPath, [script, dist({ 'assets/a.js': 'x=1' }), '--nope'], {
    encoding: 'utf8',
  });
  assert.equal(unknown.status, 2);
});
