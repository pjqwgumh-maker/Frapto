// SPDX-License-Identifier: Apache-2.0
// What `npm` sees of the package, without building anything: the manifest and the licence files that are published.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const app = fileURLToPath(new URL('..', import.meta.url));
const read = (p: string): string => readFileSync(join(app, p), 'utf8');
const pkg = JSON.parse(read('package.json')) as Record<string, unknown> & {
  scripts: Record<string, string>;
};

describe('package.json', () => {
  it('has the bin, an explicit file list and no way in but the manifest', () => {
    expect(pkg['bin']).toEqual({ frapto: 'dist/frapto.mjs' });
    expect(pkg['files']).toEqual([
      'dist/frapto.mjs',
      'LICENSE',
      'NOTICE',
      'README.md',
      'THIRD_PARTY_LICENSES.txt',
    ]);
    expect(pkg['exports']).toEqual({ './package.json': './package.json' });
    expect(pkg['type']).toBe('module');
    expect(pkg['license']).toBe('Apache-2.0');
  });

  it('asks for a Node that the bundle was built for', () => {
    expect(pkg['engines']).toEqual({ node: '>=22.12' });
  });

  it('is not publishable yet, and is set up for provenance when it will be', () => {
    expect(pkg['private']).toBe(true); // nothing in this repository publishes; removing this is a decision
    expect(pkg['publishConfig']).toEqual({ access: 'public', provenance: true });
  });

  it('has no install-time scripts, so installing it runs nothing', () => {
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepack'])
      expect(pkg.scripts[hook], hook).toBeUndefined();
  });

  it('has no runtime dependencies: everything is in the bundle (workspace packages could not be installed anyway)', () => {
    for (const field of [
      'dependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundleDependencies',
      'bundledDependencies',
    ])
      expect(pkg[field], field).toBeUndefined();
  });
});

describe('licence files of the package', () => {
  it('LICENSE is the Apache License of the repository, byte for byte', () => {
    const root = readFileSync(join(app, '..', '..', 'LICENSE'), 'utf8');
    expect(read('LICENSE')).toBe(root);
    expect(root).toContain('Apache License');
    expect(root).toContain('Version 2.0, January 2004');
  });

  it('NOTICE names the project, its licence and the bundled packages', () => {
    const notice = read('NOTICE');
    expect(notice.startsWith('Frapto\nCopyright the Frapto contributors\n')).toBe(true);
    expect(notice).toContain('Apache License, Version 2.0');
    expect(notice).toMatch(/^ {2}ink 8\.0\.0 \(MIT\)$/m);
    expect(notice).toMatch(/^ {2}yoga-layout 3\.2\.1 \(MIT\)$/m);
  });

  it('THIRD_PARTY_LICENSES.txt has a licence text for every package it lists', () => {
    const text = read('THIRD_PARTY_LICENSES.txt');
    const entries = text.split(/^={80}$/m).slice(1);
    expect(entries.length).toBeGreaterThan(30);
    for (const e of entries) {
      const name = /^\n?(\S+@\S+)\n/.exec(e)?.[1];
      expect(name, e.slice(0, 80)).toBeDefined();
      expect(e, name).toMatch(/\nLicense: (MIT|ISC|BSD-3-Clause|BSD-2-Clause|Apache-2\.0)\b/);
      expect(e, name).toMatch(/\n-{80}\n(LICENSE|LICENCE|license|License|COPYING)[^\n]*\n/i);
      expect(e.length, name).toBeGreaterThan(400);
    }
  });
});

describe('npm pack', () => {
  const home = mkdtempSync(join(tmpdir(), 'frapto-pack-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')(
    'would publish exactly the intended files (dry run, nothing is written or sent)',
    () => {
      const r = spawnSync(
        'npm',
        ['pack', '--dry-run', '--json', '--ignore-scripts', '--logs-max=0', '--offline'],
        {
          cwd: app,
          encoding: 'utf8',
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: home,
            npm_config_cache: join(home, 'cache'),
            npm_config_update_notifier: 'false',
          },
        },
      );
      expect(r.status, r.stderr).toBe(0);
      const listing = JSON.parse(r.stdout) as { files: { path: string }[] }[];
      const files = listing[0]!.files.map((f) => f.path).sort();
      // dist/frapto.mjs is only there once the bundle was built; the rest does not depend on that
      const expected = [
        'LICENSE',
        'NOTICE',
        'README.md',
        'THIRD_PARTY_LICENSES.txt',
        'package.json',
      ];
      expect(files.filter((f) => f !== 'dist/frapto.mjs')).toEqual(expected.sort());
      for (const f of files)
        expect(f, 'unexpected file in the package').not.toMatch(/\.map$|src\/|e2e\//);
    },
  );
});
