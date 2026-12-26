// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./build-cli-binary.mjs', import.meta.url));
const posix = process.platform !== 'win32';

const made = [];
process.on('exit', () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
function tmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

/** An application directory with a bundle and the three licence files the binary must carry. */
function makeApp() {
  const app = tmp('build-cli-binary-app-');
  mkdirSync(join(app, 'dist'));
  writeFileSync(join(app, 'dist', 'frapto.mjs'), '#!/usr/bin/env node\nconsole.log("hi");\n');
  for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt'])
    writeFileSync(join(app, f), `${f} text\n`);
  return app;
}

/** A directory that holds a `bun` which records its arguments (and optionally fails). */
function fakeBun({ exit = 0, version = '1.4.4' } = {}) {
  const dir = tmp('build-cli-binary-bin-');
  const log = join(dir, 'args.log');
  const body = [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi`,
    `for a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done`,
    'out=""',
    'for a in "$@"; do case "$a" in --outfile=*) out="${a#--outfile=}";; esac; done',
    `if [ ${exit} -eq 0 ] && [ -n "$out" ]; then echo binary > "$out"; fi`,
    `exit ${exit}`,
    '',
  ].join('\n');
  writeFileSync(join(dir, 'bun'), body);
  chmodSync(join(dir, 'bun'), 0o755);
  return { dir, log };
}

function run(app, { path, extra = [] } = {}) {
  return spawnSync(process.execPath, [script, '--app', app, ...extra], {
    encoding: 'utf8',
    env: { PATH: path ?? '', HOME: tmp('build-cli-binary-home-') },
  });
}

test('without bun: "skipped: bun not found", exit 0, nothing written', () => {
  const app = makeApp();
  const r = run(app, { path: tmp('build-cli-binary-empty-') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /skipped: bun not found/);
  assert.match(r.stdout, /UNVERIFIED/);
  assert.ok(!existsSync(join(app, 'dist', 'frapto-bin')));
});

test(
  'with bun: compiles dist/frapto.mjs for the host, with no .env / bunfig autoloading',
  { skip: !posix },
  () => {
    const app = makeApp();
    const bun = fakeBun();
    const r = run(app, { path: bun.dir + delimiter + '/usr/bin:/bin' });
    assert.equal(r.status, 0, r.stderr);
    const args = readFileSync(bun.log, 'utf8').trim().split('\n');
    assert.deepEqual(args.slice(0, 2), ['build', '--compile']);
    assert.ok(args.includes('--minify'));
    // a repository's .env or bunfig.toml must never configure the CLI (proxy variables, NODE_OPTIONS, ...)
    assert.ok(args.includes('--no-compile-autoload-dotenv'));
    assert.ok(args.includes('--no-compile-autoload-bunfig'));
    assert.ok(args.includes(join(app, 'dist', 'frapto.mjs')));
    assert.ok(args.includes(`--outfile=${join(app, 'dist', 'frapto-bin')}`));
    assert.ok(!args.some((a) => /^--target/.test(a)), 'host only: no cross-compilation target');
    assert.ok(existsSync(join(app, 'dist', 'frapto-bin')));
  },
);

test('the licences travel next to the binary', { skip: !posix }, () => {
  const app = makeApp();
  const bun = fakeBun();
  assert.equal(run(app, { path: bun.dir + delimiter + '/usr/bin:/bin' }).status, 0);
  const side = readFileSync(join(app, 'dist', 'frapto-bin.licenses.txt'), 'utf8');
  for (const f of ['LICENSE text', 'NOTICE text', 'THIRD_PARTY_LICENSES.txt text'])
    assert.match(side, new RegExp(f));
  assert.match(side, /Bun/, 'says what else the binary contains');
});

test('a failing bun fails the build and leaves no half-written binary', { skip: !posix }, () => {
  const app = makeApp();
  const bun = fakeBun({ exit: 7 });
  writeFileSync(join(app, 'dist', 'frapto-bin'), 'stale');
  const r = run(app, { path: bun.dir + delimiter + '/usr/bin:/bin' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /bun build failed \(exit 7\)/);
  assert.ok(!existsSync(join(app, 'dist', 'frapto-bin')), 'the stale binary is removed');
});

test('without a bundle there is nothing to compile', { skip: !posix }, () => {
  const app = makeApp();
  rmSync(join(app, 'dist', 'frapto.mjs'));
  const r = run(app, { path: fakeBun().dir + delimiter + '/usr/bin:/bin' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /build the bundle first/);
});

test('paths are arguments, never shell text', { skip: !posix }, () => {
  const app = makeApp();
  const bun = fakeBun();
  const out = join(tmp('build-cli-binary-odd-'), "we ird $(touch pwned) ';'", 'bin');
  const r = run(app, { path: bun.dir + delimiter + '/usr/bin:/bin', extra: ['--out', out] });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(out));
  assert.ok(!existsSync(join(process.cwd(), 'pwned')));
});

test(
  'a bun that is not the version the plan was written for is reported, not hidden',
  { skip: !posix },
  () => {
    const app = makeApp();
    const bun = fakeBun({ version: '9.9.9' });
    const r = run(app, { path: bun.dir + delimiter + '/usr/bin:/bin' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /bun 9\.9\.9/);
    assert.match(r.stdout + r.stderr, /1\.4\.4/);
  },
);
