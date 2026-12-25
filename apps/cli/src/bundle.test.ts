// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pkg from '../package.json';

// Builds the real bundle (same vite.config.ts as `pnpm build:cli`) into a scratch
// directory and runs it with node: the entry point must work however it is started.
const root = fileURLToPath(new URL('..', import.meta.url));
let scratch = '';
let bundle = '';

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'frapto-bundle-test-'));
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'silent',
    build: { outDir: join(scratch, 'out'), emptyOutDir: true },
  });
  bundle = join(scratch, 'out', 'frapto.mjs');
}, 60_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function node(args: string[]) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20_000 });
}

describe('dist/frapto.mjs', () => {
  it('prints the version when run directly', () => {
    const r = node([bundle, '--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${pkg.version}\n`);
    expect(r.stderr).toBe('');
  });

  it('prints the version when run through a symlink (how npm installs a bin)', () => {
    const link = join(scratch, 'frapto-link');
    symlinkSync(bundle, link);
    const r = node([link, '--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${pkg.version}\n`);
  });

  it('starts with a node shebang', () => {
    expect(readFileSync(bundle, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('never exits 0 silently when it cannot tell how it was started', () => {
    // Imported from `node -e`, process.argv[1] is not the bundle. An entry guard
    // based on argv[1] would do nothing and exit 0; the bin must always run.
    const r = node(['--input-type=module', '-e', `import(${JSON.stringify(`file://${bundle}`)})`]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('frapto:');
  });

  it('rejects unknown arguments and extra arguments with exit 2 and no echo', () => {
    const extra = node([bundle, '--version', 'extra']);
    expect(extra.status).toBe(2);
    const secret = node([bundle, '--token=hunter2-not-a-real-secret']);
    expect(secret.status).toBe(2);
    expect(secret.stdout + secret.stderr).not.toContain('hunter2');
    expect(node([bundle]).status).toBe(2);
  });

  it('does not embed the whole package.json (scripts, dependency lists)', () => {
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toContain('devDependencies');
    expect(text).not.toContain('"scripts"');
    expect(text).not.toContain('package_default');
    expect(text).toContain(pkg.version);
  });
});
