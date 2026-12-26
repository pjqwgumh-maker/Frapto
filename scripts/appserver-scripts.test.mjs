// SPDX-License-Identifier: Apache-2.0
// The root scripts that generate and check spec/app-server.schema.json. The check must go red when the generated
// file is stale, missing, never committed, or when the generator fails or silently does nothing: it must never be
// "no diff because nothing ran". The behaviour is tested by running the real script text in a throw-away git
// repository with `pnpm gen:appserver` replaced by a fake generator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts;
const SCHEMA = 'spec/app-server.schema.json';

test('gen:appserver runs the snapshot test through vitest with the update flag set', () => {
  assert.equal(
    scripts['gen:appserver'],
    'FRAPTO_UPDATE_SCHEMA=1 pnpm --filter @frapto/app-server-protocol exec vitest run src/schema.snapshot.test.ts',
  );
});

test('gen:appserver:check is a chain of && steps that regenerate from nothing and diff against the commit', () => {
  const check = scripts['gen:appserver:check'];
  assert.equal(check.split('pnpm gen:appserver').length, 2, 'it runs gen:appserver exactly once');
  assert.doesNotMatch(
    check,
    /;|\|\||\|(?!\|)|\bor\b|--no-fail|\|\| true/,
    'no step may be allowed to fail quietly',
  );
  const steps = check.split(' && ');
  assert.ok(
    steps[0].includes('rmSync') && steps[0].includes(SCHEMA),
    'the old file is removed first',
  );
  assert.equal(steps[1], 'pnpm gen:appserver');
  assert.ok(steps[2].startsWith('git diff --exit-code') && steps[2].includes(SCHEMA));
  assert.ok(steps[3].startsWith('git ls-files --error-unmatch') && steps[3].includes(SCHEMA));
  assert.equal(steps.length, 4);
});

const GOOD = '{"v":1}\n';

function runCheck({ committed, generator }) {
  const dir = mkdtempSync(join(tmpdir(), 'gen-appserver-'));
  try {
    const git = (...args) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
    git('init', '-q');
    mkdirSync(join(dir, 'spec'));
    writeFileSync(join(dir, 'README'), 'x');
    git('add', 'README');
    if (committed !== null) {
      writeFileSync(join(dir, SCHEMA), committed);
      git('add', SCHEMA);
    }
    git('commit', '-q', '-m', 'init', '--allow-empty');
    writeFileSync(join(dir, 'gen.mjs'), generator);
    const command = scripts['gen:appserver:check'].replace('pnpm gen:appserver', 'node gen.mjs');
    return spawnSync(command, { cwd: dir, shell: true, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const writes = (text) =>
  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(SCHEMA)}, ${JSON.stringify(text)});`;

test('check passes when the generator reproduces the committed file', () => {
  const r = runCheck({ committed: GOOD, generator: writes(GOOD) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('check fails when the committed file is stale', () => {
  const r = runCheck({ committed: '{"v":0}\n', generator: writes(GOOD) });
  assert.notEqual(r.status, 0);
});

test('check fails when the generator silently writes nothing (the stale file must not survive)', () => {
  const r = runCheck({ committed: GOOD, generator: '// does nothing, exits 0' });
  assert.notEqual(r.status, 0);
});

test('check fails when the generator fails, even after it wrote the right bytes', () => {
  const r = runCheck({ committed: GOOD, generator: `${writes(GOOD)} process.exit(1);` });
  assert.notEqual(r.status, 0);
});

test('check fails when the generated file was never committed', () => {
  const r = runCheck({ committed: null, generator: writes(GOOD) });
  assert.notEqual(r.status, 0);
});

test('check fails when nothing is committed and nothing is generated', () => {
  const r = runCheck({ committed: null, generator: '// does nothing' });
  assert.notEqual(r.status, 0);
});
