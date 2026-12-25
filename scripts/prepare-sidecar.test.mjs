// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostTriple, sidecarFileName } from './prepare-sidecar.mjs';

test('hostTriple reads the host line of `rustc -vV`', () => {
  const out = 'rustc 1.97.0 (x)\nbinary: rustc\nhost: x86_64-unknown-linux-gnu\nrelease: 1.97.0\n';
  assert.equal(hostTriple(out), 'x86_64-unknown-linux-gnu');
});

test('hostTriple refuses output without a host line', () => {
  assert.throws(() => hostTriple('rustc 1.97.0\n'), /host triple/);
});

test('sidecarFileName appends .exe on Windows only', () => {
  assert.equal(
    sidecarFileName('x86_64-pc-windows-msvc'),
    'frapto-relay-x86_64-pc-windows-msvc.exe',
  );
  assert.equal(sidecarFileName('aarch64-apple-darwin'), 'frapto-relay-aarch64-apple-darwin');
  assert.equal(
    sidecarFileName('x86_64-unknown-linux-gnu'),
    'frapto-relay-x86_64-unknown-linux-gnu',
  );
});

test('sidecarFileName rejects anything that is not a plain target triple', () => {
  assert.throws(() => sidecarFileName('../evil'), /triple/);
  assert.throws(() => sidecarFileName('a b'), /triple/);
});
