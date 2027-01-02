// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  cliBundlePath,
  cliResourceDir,
  cliResourcePath,
  copyCliBundle,
  sidecarFileName,
  sidecarOutDir,
  sidecarOutPath,
} from './prepare-sidecar.mjs';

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

test('the CLI bundle goes to src-tauri/resources/frapto.mjs, where tauri.conf.json bundles it from', () => {
  const root = join('/r', 'repo');
  assert.equal(cliBundlePath(root), join(root, 'apps', 'cli', 'dist', 'frapto.mjs'));
  assert.equal(cliResourceDir(root), join(root, 'apps', 'desktop', 'src-tauri', 'resources'));
  assert.equal(cliResourcePath(root), join(cliResourceDir(root), 'frapto.mjs'));
  assert.doesNotMatch(cliResourceDir(root), /binaries|relay-desktop/);
  // the same name tauri.conf.json bundles
  const conf = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );
  assert.deepEqual(Object.keys(conf.bundle.resources), ['resources/frapto.mjs']);
  assert.equal(conf.bundle.resources['resources/frapto.mjs'], 'frapto.mjs');
});

test('copyCliBundle copies the built CLI byte for byte and refuses to run without one', () => {
  const root = mkdtempSync(join(tmpdir(), 'frapto-prepare-cli-'));
  try {
    assert.throws(() => copyCliBundle(root), /frapto.*build/i, 'no CLI built yet');
    assert.equal(existsSync(cliResourcePath(root)), false, 'nothing is left behind');
    mkdirSync(join(root, 'apps', 'cli', 'dist'), { recursive: true });
    const body = '#!/usr/bin/env node\nconsole.log("é");\n';
    writeFileSync(cliBundlePath(root), body);
    const out = copyCliBundle(root);
    assert.equal(out, cliResourcePath(root));
    assert.equal(readFileSync(out, 'utf8'), body);
    // a second run replaces it
    writeFileSync(cliBundlePath(root), body + '// v2\n');
    copyCliBundle(root);
    assert.equal(readFileSync(out, 'utf8'), body + '// v2\n');
    // an empty bundle is a failed build, not a CLI
    writeFileSync(cliBundlePath(root), '');
    assert.throws(() => copyCliBundle(root), /empty/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
