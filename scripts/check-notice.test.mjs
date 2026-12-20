// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-notice.mjs', import.meta.url));

function run(css, notice) {
  const dir = mkdtempSync(join(tmpdir(), 'check-notice-'));
  const cssPath = join(dir, 'out.css');
  const noticePath = join(dir, 'NOTICE');
  writeFileSync(cssPath, css);
  writeFileSync(noticePath, notice);
  return spawnSync(process.execPath, [script, cssPath, '--notice', noticePath], {
    encoding: 'utf8',
  });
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
