// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-pins.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function run(manifest, { name = 'package.json' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pins-'));
  try {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify({ name: 'x', version: '0.0.0', ...manifest }));
    return spawnSync(process.execPath, [script, p], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('fails on a caret range', () => {
  const r = run({ dependencies: { left: '^1.2.3' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /left/);
  assert.match(r.stderr, /\^1\.2\.3/);
});

test('fails on a tilde range', () => {
  const r = run({ devDependencies: { right: '~1.2.3' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /right/);
});

test('fails on latest, a git URL and a file: path', () => {
  for (const spec of [
    'latest',
    'git+https://example.invalid/a/b.git',
    'github:a/b',
    'file:../x',
    'link:../x',
  ]) {
    const r = run({ dependencies: { dep: spec } });
    assert.equal(r.status, 1, `${spec} must fail`);
  }
});

test('fails on other loose specifiers: ranges, wildcards, aliases, tags, workspace ranges', () => {
  for (const spec of [
    '>=1.2.3',
    '1.x',
    '1.2',
    '*',
    '',
    '1.2.3 - 2.0.0',
    '1.2.3 || 2.0.0',
    'npm:other@1.2.3',
    'next',
    'workspace:^',
    'workspace:~1.0.0',
    'https://example.invalid/pkg.tgz',
  ]) {
    const r = run({ optionalDependencies: { dep: spec } });
    assert.equal(r.status, 1, `${JSON.stringify(spec)} must fail`);
  }
});

test('allows workspace:* and exact versions including prereleases', () => {
  const r = run({
    dependencies: { a: '1.2.3', b: 'workspace:*', c: '1.2.3-rc.1' },
    devDependencies: { d: '0.0.1', e: '10.20.30-beta.2' },
    optionalDependencies: { f: '2.0.0' },
  });
  assert.equal(r.status, 0, r.stderr);
});

test('fails when a workspace declares a lifecycle script', () => {
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    const r = run({ scripts: { [hook]: 'node x.js' } });
    assert.equal(r.status, 1, `${hook} must fail`);
    assert.match(r.stderr, new RegExp(hook));
  }
});

test('allows ordinary scripts', () => {
  const r = run({ scripts: { build: 'vite build', test: 'vitest run' } });
  assert.equal(r.status, 0, r.stderr);
});

test('fails on an unreadable or invalid manifest and on no match', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-pins-'));
  try {
    const bad = join(dir, 'package.json');
    writeFileSync(bad, '{not json');
    assert.equal(spawnSync(process.execPath, [script, bad]).status, 1);
    assert.equal(spawnSync(process.execPath, [script, join(dir, 'missing.json')]).status, 1);
    mkdirSync(join(dir, 'empty'));
    assert.equal(
      spawnSync(process.execPath, [script, join(dir, 'empty', '*', 'package.json')]).status,
      1,
    );
    assert.equal(spawnSync(process.execPath, [script], { cwd: dir }).status, 1); // no pnpm-workspace.yaml
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes on the manifests of this repository', () => {
  const r = spawnSync(process.execPath, [script], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the root check:pins script passes no hard-coded globs (they come from pnpm-workspace.yaml)', () => {
  const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(root.scripts['check:pins'], 'node scripts/check-pins.mjs');
});

test('fails on a bad manifest found through a glob', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-pins-'));
  try {
    mkdirSync(join(dir, 'pkgs', 'a'), { recursive: true });
    mkdirSync(join(dir, 'pkgs', 'b'), { recursive: true });
    writeFileSync(join(dir, 'pkgs', 'a', 'package.json'), '{"dependencies":{"x":"1.0.0"}}');
    writeFileSync(join(dir, 'pkgs', 'b', 'package.json'), '{"dependencies":{"y":"^1.0.0"}}');
    const r = spawnSync(process.execPath, [script, join(dir, 'pkgs', '*', 'package.json')], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /y/);
    assert.doesNotMatch(r.stderr, /dependencies\.x /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every action in cli.yml is SHA-pinned and the SHA is one desktop.yml already uses', () => {
  const cli = readFileSync(join(repoRoot, '.github/workflows/cli.yml'), 'utf8');
  const desktop = readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8');
  const uses = [...cli.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) {
    assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a full commit SHA`);
    assert.ok(desktop.includes(u), `${u} is not used in desktop.yml`);
  }
});

test('rejects peerDependencies ranges; exact peers are allowed', () => {
  assert.equal(run({ peerDependencies: { react: '>=19.3.0' } }).status, 1);
  assert.match(run({ peerDependencies: { react: '^19.0.0' } }).stderr, /peerDependencies\.react/);
  assert.equal(run({ peerDependencies: { react: '19.3.1' } }).status, 0);
});

test('rejects range-valued overrides, resolutions and pnpm.overrides; exact values are allowed', () => {
  for (const manifest of [
    { overrides: { foo: '*' } },
    { overrides: { foo: '^1.0.0' } },
    { resolutions: { foo: '~1.2.3' } },
    { pnpm: { overrides: { foo: '>=1' } } },
    { pnpm: { overrides: { 'foo@<2': 'latest' } } },
    { pnpm: { overrides: { foo: 'npm:bar@1.0.0' } } },
    { pnpm: { overrides: { foo: '$bar' } } },
    { overrides: { foo: { bar: '^1.0.0' } } }, // npm-style nested overrides
    { overrides: 'not-an-object' },
  ]) {
    assert.equal(run(manifest).status, 1, JSON.stringify(manifest));
  }
  for (const manifest of [
    { overrides: { foo: '1.2.3' } },
    { resolutions: { foo: '1.2.3-rc.1' } },
    { pnpm: { overrides: { 'foo@<2': '1.2.3' } } },
    { overrides: { foo: { bar: '1.0.0' } } },
  ]) {
    const r = run(manifest);
    assert.equal(r.status, 0, JSON.stringify(manifest) + r.stderr);
  }
});

test('rejects bundleDependencies and bundledDependencies in any form', () => {
  assert.equal(run({ bundleDependencies: ['a'] }).status, 1);
  assert.equal(run({ bundledDependencies: ['a'] }).status, 1);
  assert.equal(run({ bundleDependencies: true }).status, 1);
});

test('rejects the prepare hooks and prepublish too', () => {
  for (const hook of ['preprepare', 'postprepare', 'prepublish']) {
    const r = run({ scripts: { [hook]: 'node x.js' } });
    assert.equal(r.status, 1, `${hook} must fail`);
    assert.match(r.stderr, new RegExp(hook));
  }
});

test('importing the library has no side effects', async () => {
  const before = process.exitCode;
  const lib = await import('./check-pins-lib.mjs');
  assert.equal(process.exitCode, before);
  assert.equal(lib.isPinned('1.2.3'), true);
  assert.equal(lib.isPinned('^1.2.3'), false);
  assert.deepEqual(lib.checkManifest({ dependencies: { a: '1.0.0' } }), []);
});

function workspace(files, { yaml = 'packages:\n  - packages/*\n  - apps/*\n' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pins-ws-'));
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), yaml);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify(content));
  }
  return dir;
}

test('with no arguments it checks the root manifest and every workspace listed in pnpm-workspace.yaml', () => {
  const dir = workspace({
    'package.json': { devDependencies: { a: '1.0.0' } },
    'packages/one/package.json': { dependencies: { b: '1.0.0' } },
    'apps/two/package.json': { dependencies: { c: '^1.0.0' } },
  });
  try {
    const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /apps\/two\/package\.json/);
    assert.match(r.stderr, /dependencies\.c/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a workspace directory added to pnpm-workspace.yaml is covered without touching the script', () => {
  const dir = workspace(
    {
      'package.json': {},
      'tools/x/package.json': { dependencies: { z: '*' } },
    },
    { yaml: 'packages:\n  - "tools/*"\n' },
  );
  try {
    const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /tools\/x\/package\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes on a clean workspace and fails on an unparsable or unsupported pnpm-workspace.yaml', () => {
  const good = workspace({
    'package.json': { devDependencies: { a: '1.0.0' } },
    'packages/one/package.json': { dependencies: { b: '1.0.0' } },
  });
  try {
    const r = spawnSync(process.execPath, [script], { cwd: good, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(good, { recursive: true, force: true });
  }
  for (const yaml of [
    'nothing: here\n', // no packages list
    'packages:\n  - packages/*\noverrides:\n  foo: "*"\n',
    'packages:\n  - packages/*\ncatalog:\n  foo: ^1.0.0\n',
    'packages:\n  - packages/*\ncatalogs:\n  x:\n    foo: ^1.0.0\n',
  ]) {
    const dir = workspace({ 'package.json': {} }, { yaml });
    try {
      const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 1, yaml);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('cli.yml runs check:pins and the scripts tests (including these) in the unit job', () => {
  const cli = readFileSync(join(repoRoot, '.github/workflows/cli.yml'), 'utf8');
  const unit = cli.slice(cli.indexOf('\n  unit:'), cli.indexOf('\n  e2e:'));
  assert.match(unit, /run: pnpm check:pins/);
  assert.match(unit, /run: pnpm test:scripts/);
});

test('the two app-server workspaces are covered by the pin check', async () => {
  const { defaultPatterns, expand } = await import('./check-pins-lib.mjs');
  const covered = defaultPatterns(repoRoot)
    .flatMap((pattern) => expand(join(repoRoot, pattern)))
    .map((file) => file.slice(repoRoot.length).replace(/\\/g, '/').replace(/^\//, ''));
  for (const name of ['app-server-protocol', 'app-server-client']) {
    const rel = `packages/${name}/package.json`;
    assert.ok(covered.includes(rel), `${rel} is not covered by check:pins (${covered.join(', ')})`);
    const manifest = JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));
    assert.equal(manifest.private, true, `${rel} must be private`);
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
      assert.equal(manifest.scripts?.[hook], undefined, `${rel} must not declare ${hook}`);
    }
  }
});
