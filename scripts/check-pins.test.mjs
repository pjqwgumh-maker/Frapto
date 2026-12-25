// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
    assert.equal(spawnSync(process.execPath, [script]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('passes on the manifests of this repository', () => {
  const r = spawnSync(
    process.execPath,
    [script, 'package.json', 'packages/*/package.json', 'apps/*/package.json'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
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

test('every action in cli.yml is SHA-pinned and the SHA is one desktop.yml already uses', async () => {
  const { readFileSync } = await import('node:fs');
  const cli = readFileSync(join(repoRoot, '.github/workflows/cli.yml'), 'utf8');
  const desktop = readFileSync(join(repoRoot, '.github/workflows/desktop.yml'), 'utf8');
  const uses = [...cli.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) {
    assert.match(u, /@[0-9a-f]{40}$/, `${u} is not pinned to a full commit SHA`);
    assert.ok(desktop.includes(u), `${u} is not used in desktop.yml`);
  }
});
