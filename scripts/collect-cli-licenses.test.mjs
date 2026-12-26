// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_LICENSES,
  LICENSE_OVERRIDES,
  chooseLicense,
  generate,
  listedPackages,
} from './collect-cli-licenses.mjs';

const script = fileURLToPath(new URL('./collect-cli-licenses.mjs', import.meta.url));
const MIT_TEXT =
  'MIT License\n\nCopyright (c) Alice Example\n\nPermission is hereby granted, free of charge...\n';

const made = [];
process.on('exit', () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/**
 * A repository shaped like the real one: node_modules/.pnpm/<name>@<version>/node_modules/<name> with the files of
 * each package, a lockfile, a built bundle whose `// <path>` comments name the modules, and a root NOTICE.
 */
function makeRepo(
  pkgs,
  { order, notice = 'Frapto\nCopyright the Frapto contributors\n', lock } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'collect-cli-licenses-'));
  made.push(root);
  const regions = [];
  const lockLines = ['lockfileVersion: "9.0"', '', 'packages:', ''];
  for (const p of pkgs) {
    const dirName = `${p.name.replace('/', '+')}@${p.version}${p.peer ?? ''}`;
    const pkgDir = join(
      root,
      'node_modules',
      '.pnpm',
      dirName,
      'node_modules',
      ...p.name.split('/'),
    );
    mkdirSync(pkgDir, { recursive: true });
    const manifest = { name: p.name, version: p.dirVersion ?? p.version };
    if (p.license !== undefined) manifest.license = p.license;
    if (p.licenses !== undefined) manifest.licenses = p.licenses;
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest));
    const files = p.files ?? { LICENSE: MIT_TEXT };
    for (const [f, text] of Object.entries(files)) writeFileSync(join(pkgDir, f), text);
    regions.push(
      `// ../../node_modules/.pnpm/${dirName}/node_modules/${p.name}/index.js\nconst x = 1;`,
    );
    if (!p.notInLock) {
      lockLines.push(
        `  ${p.name.startsWith('@') ? `'${p.name}@${p.version}'` : `${p.name}@${p.version}`}:`,
      );
      lockLines.push(
        `    resolution: {integrity: sha512-${p.name.replace(/\W/g, '')}${p.version}==}`,
        '',
      );
    }
  }
  regions.push('// ../../packages/agent-core/src/loop.ts\nconst first = 1;'); // first party: never listed
  const body = (order ? order.map((i) => regions[i]) : regions).join('\n');
  mkdirSync(join(root, 'apps', 'cli', 'dist'), { recursive: true });
  writeFileSync(join(root, 'apps', 'cli', 'dist', 'frapto.mjs'), `#!/usr/bin/env node\n${body}\n`);
  writeFileSync(join(root, 'pnpm-lock.yaml'), lock ?? lockLines.join('\n'));
  writeFileSync(join(root, 'NOTICE'), notice);
  return root;
}

const INK = { name: 'ink', version: '8.0.0', peer: '_react@19.3.1', license: 'MIT' };
const CHALK = { name: 'chalk', version: '6.0.1', license: 'MIT' };

function run(root, extra = []) {
  return spawnSync(
    process.execPath,
    [script, '--root', root, '--app', join(root, 'apps', 'cli'), ...extra],
    {
      encoding: 'utf8',
    },
  );
}
const read = (root, rel) => readFileSync(join(root, rel), 'utf8');

test('emits every package of a fixture list with its version, licence and text', () => {
  const root = makeRepo([
    INK,
    {
      name: '@scope/pkg',
      version: '1.2.3',
      license: 'ISC',
      files: { 'LICENSE.txt': 'ISC License\n\nCopyright (c) Bob\n' },
    },
    CHALK,
  ]);
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  const text = read(root, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.deepEqual(
    listedPackages(text).map((p) => `${p.name}@${p.version}`),
    ['@scope/pkg@1.2.3', 'chalk@6.0.1', 'ink@8.0.0'],
  );
  assert.match(text, /License: MIT/);
  assert.match(text, /License: ISC/);
  assert.match(text, /Copyright \(c\) Alice Example/);
  assert.match(text, /Copyright \(c\) Bob/);
  assert.match(text, /Integrity: sha512-ink8\.0\.0==/);
  assert.doesNotMatch(
    text,
    /agent-core|first-party/,
    'workspace packages are ours, not third party',
  );
});

test('writes no absolute path and does not depend on where the checkout is', () => {
  const a = makeRepo([INK, CHALK]);
  const b = makeRepo([INK, CHALK]);
  assert.equal(run(a).status, 0);
  assert.equal(run(b).status, 0);
  const text = read(a, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.equal(text, read(b, 'apps/cli/THIRD_PARTY_LICENSES.txt'));
  assert.ok(!text.includes(a));
  assert.ok(!read(a, 'apps/cli/NOTICE').includes(a));
});

test('fails on a licence outside the allow list, naming the package and the licence', () => {
  for (const bad of [
    'GPL-3.0-only',
    'AGPL-3.0-or-later',
    'LGPL-2.1',
    'MPL-2.0',
    'UNLICENSED',
    'SEE LICENSE IN LICENSE.md',
    'WTFPL',
    '(MIT AND GPL-3.0-only)',
    'Custom',
    'BSD',
  ]) {
    const root = makeRepo([INK, { name: 'bad-dep', version: '1.0.0', license: bad }]);
    const r = run(root);
    assert.equal(r.status, 1, `${bad}: ${r.stderr}`);
    assert.match(r.stderr, /bad-dep@1\.0\.0/);
    assert.match(r.stderr, /not allowed|not an allowed/);
  }
});

test('fails on a package that declares no licence at all', () => {
  const root = makeRepo([INK, { name: 'mystery', version: '1.0.0' }]);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mystery@1\.0\.0.*(no licen[sc]e|unknown)/);
});

test('accepts every allowed id and writes nothing when one package fails', () => {
  for (const ok of ALLOWED_LICENSES) {
    const root = makeRepo([{ name: 'fine', version: '1.0.0', license: ok }]);
    assert.equal(run(root).status, 0, ok);
  }
  const root = makeRepo([INK, { name: 'bad-dep', version: '1.0.0', license: 'GPL-3.0-only' }]);
  assert.equal(run(root).status, 1);
  assert.throws(() => read(root, 'apps/cli/THIRD_PARTY_LICENSES.txt'));
  assert.equal(read(root, 'NOTICE'), 'Frapto\nCopyright the Frapto contributors\n');
});

test('an OR expression takes its allowed side and records which; AND needs every side allowed', () => {
  assert.deepEqual(chooseLicense('(MIT OR CC0-1.0)'), { ok: true, chosen: 'MIT' });
  assert.deepEqual(chooseLicense('(CC0-1.0 OR MIT)'), { ok: true, chosen: 'MIT' });
  assert.deepEqual(chooseLicense('MIT OR GPL-3.0-only'), { ok: true, chosen: 'MIT' });
  assert.deepEqual(chooseLicense('(MIT AND ISC)'), { ok: true, chosen: 'MIT AND ISC' });
  assert.equal(chooseLicense('(MIT AND GPL-3.0-only)').ok, false);
  assert.equal(chooseLicense('GPL-3.0-only OR LGPL-2.1').ok, false);
  assert.equal(chooseLicense('MIT WITH Classpath-exception-2.0').ok, false);
  assert.equal(chooseLicense('').ok, false);
  assert.equal(chooseLicense('MIT OR').ok, false);
  assert.equal(chooseLicense('((MIT').ok, false);
  const root = makeRepo([{ name: 'dual', version: '4.41.0', license: '(MIT OR CC0-1.0)' }]);
  assert.equal(run(root).status, 0);
  const text = read(root, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.match(text, /License: MIT \(declared: \(MIT OR CC0-1\.0\)\)/);
  assert.match(read(root, 'NOTICE'), /dual 4\.41\.0 \(MIT\)/);
});

test('the legacy license object and licenses array forms are understood', () => {
  const root = makeRepo([
    { name: 'old1', version: '1.0.0', license: { type: 'MIT' } },
    { name: 'old2', version: '1.0.0', licenses: [{ type: 'ISC' }] },
  ]);
  assert.equal(run(root).status, 0, run(root).stderr);
  const bad = makeRepo([
    { name: 'old3', version: '1.0.0', licenses: [{ type: 'MIT' }, { type: 'GPL-2.0' }] },
  ]);
  assert.equal(run(bad).status, 1);
});

test('fails on a package with no licence text, unless an explicit override names that exact version', () => {
  const bare = {
    name: 'no-text',
    version: '1.0.0',
    license: 'MIT',
    files: { 'README.md': 'readme' },
  };
  const r = run(makeRepo([INK, bare]));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no-text@1\.0\.0.*no licen[sc]e (text|file)/);
  // yoga-layout@3.2.1 ships none: it has an explicit override; another version of it does not
  const yoga = {
    name: 'yoga-layout',
    version: '3.2.1',
    license: 'MIT',
    files: { 'README.md': 'readme' },
  };
  const ok = makeRepo([INK, yoga]);
  const okRun = run(ok);
  assert.equal(okRun.status, 0, okRun.stderr);
  const text = read(ok, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.match(text, /yoga-layout@3\.2\.1/);
  assert.match(text, /Copyright \(c\) Meta Platforms, Inc\. and affiliates\./);
  const other = run(makeRepo([INK, { ...yoga, version: '3.3.0' }]));
  assert.equal(other.status, 1);
  assert.match(other.stderr, /yoga-layout@3\.3\.0/);
  // the shipped override is exact, carries the copyright line and the licence it was written for
  const o = LICENSE_OVERRIDES['yoga-layout@3.2.1'];
  assert.equal(o.license, 'MIT');
  assert.match(o.text, /Copyright \(c\) Meta Platforms, Inc\. and affiliates\./);
  assert.match(o.text, /Permission is hereby granted/);
  assert.ok(o.source.length > 10);
});

test('an override is refused when the package now declares a different licence', () => {
  const r = run(
    makeRepo([{ name: 'yoga-layout', version: '3.2.1', license: 'Apache-2.0', files: {} }]),
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /yoga-layout@3\.2\.1.*override/);
});

test('includes NOTICE files, not only LICENSE', () => {
  const root = makeRepo([
    {
      name: 'es-toolkit',
      version: '1.54.0',
      license: 'MIT',
      files: { LICENSE: MIT_TEXT, NOTICE: 'es-toolkit\n\nParts derived from Lodash.\n' },
    },
  ]);
  assert.equal(run(root).status, 0);
  const text = read(root, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.match(text, /NOTICE\n.*\nParts derived from Lodash\./s);
  assert.match(text, /Copyright \(c\) Alice Example/);
});

test('lists every bundled version of a package separately', () => {
  const root = makeRepo([
    { name: 'ansi-styles', version: '6.2.3', license: 'MIT' },
    { name: 'ansi-styles', version: '7.0.0', license: 'MIT' },
  ]);
  assert.equal(run(root).status, 0);
  assert.deepEqual(
    listedPackages(read(root, 'apps/cli/THIRD_PARTY_LICENSES.txt')).map(
      (p) => `${p.name}@${p.version}`,
    ),
    ['ansi-styles@6.2.3', 'ansi-styles@7.0.0'],
  );
});

test('output is deterministic: sorted, independent of the order in the bundle', () => {
  const pkgs = [CHALK, INK, { name: 'a-dep', version: '2.0.0', license: 'ISC' }];
  const a = makeRepo(pkgs);
  const b = makeRepo(pkgs, { order: [3, 2, 1, 0] });
  assert.equal(run(a).status, 0);
  assert.equal(run(b).status, 0);
  for (const f of ['apps/cli/THIRD_PARTY_LICENSES.txt', 'apps/cli/NOTICE', 'NOTICE']) {
    assert.equal(read(a, f), read(b, f), f);
  }
  const first = read(a, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  assert.equal(run(a).status, 0);
  assert.equal(read(a, 'apps/cli/THIRD_PARTY_LICENSES.txt'), first);
  assert.deepEqual(
    listedPackages(first).map((p) => p.name),
    ['a-dep', 'chalk', 'ink'],
  );
});

test('fails on a package that is not in the lockfile, and on an installed version that differs', () => {
  const r = run(makeRepo([INK, { ...CHALK, notInLock: true }]));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chalk@6\.0\.1.*lockfile/);
  const r2 = run(makeRepo([INK, { ...CHALK, dirVersion: '6.0.2' }]));
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /chalk.*6\.0\.2.*6\.0\.1|6\.0\.1.*6\.0\.2/);
});

test('refuses to write an empty list (a bundle whose modules cannot be read)', () => {
  const root = makeRepo([INK]);
  writeFileSync(join(root, 'apps/cli/dist/frapto.mjs'), '#!/usr/bin/env node\nconsole.log(1);\n');
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no third-party package/);
  const missing = makeRepo([INK]);
  rmSync(join(missing, 'apps/cli/dist/frapto.mjs'));
  const m = run(missing);
  assert.equal(m.status, 1);
  assert.match(m.stderr, /build the bundle first|cannot read/);
});

test('NOTICE: the generated block is added once, keeps the rest of the file and is replaced on regeneration', () => {
  const original =
    'Frapto\nCopyright the Frapto contributors\n\nFonts: Schibsted Grotesk (OFL-1.1)\n';
  const root = makeRepo([INK, CHALK], { notice: original });
  assert.equal(run(root).status, 0);
  const once = read(root, 'NOTICE');
  assert.ok(once.startsWith(original), 'the hand-written part stays first');
  assert.match(once, /ink 8\.0\.0 \(MIT\)/);
  assert.match(once, /chalk 6\.0\.1 \(MIT\)/);
  assert.match(once, /THIRD_PARTY_LICENSES\.txt/);
  assert.equal((once.match(/BEGIN GENERATED/g) ?? []).length, 1);
  assert.equal(run(root).status, 0);
  assert.equal(read(root, 'NOTICE'), once);
  // a package that went away leaves the block
  writeFileSync(
    join(root, 'apps/cli/dist/frapto.mjs'),
    readFileSync(join(root, 'apps/cli/dist/frapto.mjs'), 'utf8').replace(
      /\/\/ [^\n]*chalk[^\n]*\n/,
      '// ../../packages/x/y.ts\n',
    ),
  );
  assert.equal(run(root).status, 0);
  assert.doesNotMatch(read(root, 'NOTICE'), /chalk 6\.0\.1/);
  // the package's own NOTICE: Frapto header + the same block, no desktop fonts
  const own = read(root, 'apps/cli/NOTICE');
  assert.match(
    own,
    /^Frapto\nCopyright the Frapto contributors\nLicensed under the Apache License, Version 2\.0/,
  );
  assert.match(own, /ink 8\.0\.0 \(MIT\)/);
  assert.doesNotMatch(own, /Schibsted/);
});

test('--check: exit 0 when everything is current, 1 and no write when the licences file is stale', () => {
  const root = makeRepo([INK, CHALK]);
  assert.equal(run(root).status, 0);
  assert.equal(run(root, ['--check']).status, 0);
  const file = join(root, 'apps/cli/THIRD_PARTY_LICENSES.txt');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace('MIT License', 'MIT Licence'));
  const r = run(root, ['--check']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /THIRD_PARTY_LICENSES\.txt is out of date/);
  assert.match(readFileSync(file, 'utf8'), /MIT Licence/, '--check never writes');
  writeFileSync(file, text);
  assert.equal(run(root, ['--check']).status, 0);
});

test('--check fails when a bundled package is missing from NOTICE (root or package)', () => {
  const root = makeRepo([INK, CHALK]);
  assert.equal(run(root).status, 0);
  for (const f of ['NOTICE', 'apps/cli/NOTICE']) {
    const p = join(root, f);
    const before = readFileSync(p, 'utf8');
    writeFileSync(p, before.replace(/^.*chalk 6\.0\.1.*\n/m, ''));
    const r = run(root, ['--check']);
    assert.equal(r.status, 1, f);
    assert.match(r.stderr, new RegExp(`${f.replace('/', '\\/')} is out of date`));
    writeFileSync(p, before);
  }
  const noBlock = join(root, 'NOTICE');
  writeFileSync(noBlock, 'Frapto\n');
  assert.equal(run(root, ['--check']).status, 1);
});

test('generate() is usable as a library and reports problems instead of exiting', () => {
  const root = makeRepo([{ name: 'bad-dep', version: '1.0.0', license: 'GPL-3.0-only' }]);
  const r = generate({ root, appDir: join(root, 'apps', 'cli'), write: false });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /bad-dep@1\.0\.0/.test(p)));
  assert.equal(dirname(join(root, 'x')), root);
});
