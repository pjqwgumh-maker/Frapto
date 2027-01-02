// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { sidecarFileName, sidecarOutDir, sidecarOutPath } from './prepare-sidecar.mjs';

test('the sidecar goes into apps/desktop/src-tauri/binaries, never into Relay Desktop’s', () => {
  const root = join('/r', 'repo');
  assert.equal(sidecarOutDir(root), join(root, 'apps', 'desktop', 'src-tauri', 'binaries'));
  assert.doesNotMatch(sidecarOutDir(root), /relay-desktop/);
});

test('the sidecar file is frapto-relay-<triple>, with .exe on Windows only', () => {
  const root = join('/r', 'repo');
  assert.equal(
    sidecarOutPath(root, 'x86_64-unknown-linux-gnu'),
    join(sidecarOutDir(root), 'frapto-relay-x86_64-unknown-linux-gnu'),
  );
  assert.equal(
    sidecarOutPath(root, 'x86_64-pc-windows-msvc'),
    join(sidecarOutDir(root), 'frapto-relay-x86_64-pc-windows-msvc.exe'),
  );
  assert.equal(sidecarFileName('aarch64-apple-darwin'), 'frapto-relay-aarch64-apple-darwin');
});

test('a triple that is not a plain target triple is refused (no path escape)', () => {
  assert.throws(() => sidecarOutPath('/r/repo', '../../evil'), /triple/);
});
