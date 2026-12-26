// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkBundle } from './check-cli-bundle.mjs';

const script = fileURLToPath(new URL('./check-cli-bundle.mjs', import.meta.url));

// A small bundle in the shape rolldown writes: a shebang, node imports, and one `// <module path>` comment before
// each module. Everything the checker looks at is derived from those comments and the text itself.
const REGION_INK =
  '// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/build/ink.js';
const REGION_GREP = '// ../../packages/agent-core/src/tools/grep.ts';
function bundleText(extra = '') {
  return [
    '#!/usr/bin/env node',
    'import { readFileSync } from "node:fs";',
    'import os from "os";', // a builtin without the node: prefix is still a builtin
    REGION_GREP,
    'const workerOptions = { eval: true, env: {} };', // the documented grep worker
    REGION_INK,
    'if (process.argv.includes("--version")) console.log("1.2.3");',
    'else if (process.argv.includes("--help")) console.log("usage: frapto");',
    'else process.exitCode = 2;',
    extra,
    '',
  ].join('\n');
}
const SEP = '='.repeat(80);
function licenseText(ids = ['ink@8.0.0']) {
  return ids.map((id) => `${SEP}\n${id}\nLicense: MIT\n${SEP}\nMIT License\n`).join('\n');
}

const MANIFEST = {
  name: 'frapto',
  version: '1.2.3',
  license: 'Apache-2.0',
  type: 'module',
  bin: { frapto: 'dist/frapto.mjs' },
  files: ['dist/frapto.mjs', 'LICENSE', 'NOTICE', 'README.md', 'THIRD_PARTY_LICENSES.txt'],
  engines: { node: '>=22.12' },
  exports: { './package.json': './package.json' },
  scripts: { build: 'vite build' },
};

const made = [];
/** An application directory shaped like apps/cli after a build. */
function makeApp({
  bundle = bundleText(),
  licenses = licenseText(),
  manifest = {},
  mode = 0o755,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-cli-bundle-'));
  made.push(dir);
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'frapto.mjs'), bundle);
  chmodSync(join(dir, 'dist', 'frapto.mjs'), mode);
  writeFileSync(join(dir, 'THIRD_PARTY_LICENSES.txt'), licenses);
  for (const f of ['LICENSE', 'NOTICE', 'README.md']) writeFileSync(join(dir, f), `${f}\n`);
  const m = { ...MANIFEST, ...manifest };
  for (const [k, v] of Object.entries(m)) if (v === undefined) delete m[k];
  writeFileSync(join(dir, 'package.json'), JSON.stringify(m, null, 2));
  return dir;
}
process.on('exit', () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const fast = { pack: false }; // npm pack is exercised by its own tests
function problems(dir, opts = {}) {
  return checkBundle({ appDir: dir, env: {}, ...fast, ...opts });
}
function assertProblem(list, re) {
  assert.ok(
    list.some((p) => re.test(p)),
    `expected a problem matching ${re}, got:\n${list.join('\n') || '(none)'}`,
  );
}

test('passes on a good fixture bundle', () => {
  assert.deepEqual(problems(makeApp()), []);
});

test('fails on a bare import in the bundle (static, dynamic and require forms)', () => {
  for (const extra of [
    'import leftPad from "left-pad";',
    'const m = await import("left-pad");',
    'const r = __require("left-pad");',
    'import "left-pad";',
    'export { x } from "left-pad";',
    'const m = await import("./neighbour.mjs");',
  ]) {
    assertProblem(problems(makeApp({ bundle: bundleText(extra) })), /bare import|relative import/);
  }
});

test('accepts node builtins with and without the node: prefix and subpaths', () => {
  const extra = [
    'import { readFile } from "node:fs/promises";',
    'import * as y from "fs/promises";',
    'const e = typeof __require === "function" ? __require("events") : readFile && y;',
  ].join('\n');
  assert.deepEqual(problems(makeApp({ bundle: bundleText(extra) })), []);
});

test('fails when --version exits non-zero', () => {
  const bundle = bundleText().replace('console.log("1.2.3")', 'process.exit(1)');
  assertProblem(problems(makeApp({ bundle })), /--version exited 1/);
});

test('fails when --version prints something other than the package version', () => {
  const bundle = bundleText().replace('console.log("1.2.3")', 'console.log("9.9.9")');
  assertProblem(problems(makeApp({ bundle })), /--version printed "9\.9\.9"/);
});

test('fails when --help exits non-zero', () => {
  const bundle = bundleText().replace('console.log("usage: frapto")', 'process.exit(3)');
  assertProblem(problems(makeApp({ bundle })), /--help exited 3/);
});

test('runs the bundle alone: a file next to it that it needs is not there', () => {
  // The bundle works where it is built (a neighbour exists) but not as a single file somewhere else.
  const dir = makeApp({
    bundle: bundleText(
      'import { readFileSync as r } from "node:fs";\nr(new URL("./neighbour.json", import.meta.url));',
    ),
  });
  writeFileSync(join(dir, 'dist', 'neighbour.json'), '{}');
  assertProblem(problems(dir), /--version exited 1/);
});

test('fails on a token-like string', () => {
  for (const tok of [
    'frl_' + 'A1b2C3d4E5f6G7h8I9j0K1l2',
    'sk-' + 'a'.repeat(30),
    'ghp_' + 'B'.repeat(36),
    'AKIA' + 'Q'.repeat(16),
    '-----BEGIN RSA PRIVATE KEY-----\\n' + 'MIIEowIBAAKCAQEA'.repeat(4),
  ]) {
    assertProblem(problems(makeApp({ bundle: bundleText(`const t = "${tok}";`) })), /token-like/);
  }
});

test('does not mistake the regular expressions of the redactor for tokens', () => {
  const extra = 'const re = /frl_[0-9A-Za-z]{20,}/g, k = /sk-[A-Za-z0-9_-]{20,}/;';
  assert.deepEqual(problems(makeApp({ bundle: bundleText(extra) })), []);
});

test('fails when a secret from the build environment is in the bundle', () => {
  const secret = 'build-env-secret-value-1234';
  const dir = makeApp({ bundle: bundleText(`const s = "${secret}";`) });
  assertProblem(
    problems(dir, { env: { SOME_API_KEY: secret } }),
    /environment variable SOME_API_KEY/,
  );
  // a short or non-secret-looking variable is not a secret
  assert.deepEqual(problems(dir, { env: { SHORT_TOKEN: 'abc', LANG: secret } }), []);
});

test('fails when the size budget is exceeded', () => {
  const dir = makeApp({ bundle: bundleText('// ' + 'x'.repeat(5000)) });
  assertProblem(problems(dir, { maxSize: 2000 }), /size \d+ .* exceeds the budget of 2000/);
  assert.deepEqual(problems(dir, { maxSize: 100_000 }), []);
});

test('fails when a bundled package is missing from the licenses file', () => {
  const bundle = bundleText(
    '// ../../node_modules/.pnpm/chalk@6.0.1/node_modules/chalk/source/index.js\nconst c = 1;',
  );
  assertProblem(
    problems(makeApp({ bundle })),
    /THIRD_PARTY_LICENSES\.txt .*missing.*chalk@6\.0\.1/,
  );
});

test('a different version of a listed package is a different package', () => {
  const dir = makeApp({ licenses: licenseText(['ink@7.0.0']) });
  assertProblem(problems(dir), /missing.*ink@8\.0\.0/);
});

test('fails when the licenses file lists a package that is not bundled', () => {
  const dir = makeApp({ licenses: licenseText(['ink@8.0.0', 'left-pad@1.0.0']) });
  assertProblem(problems(dir), /not in the bundle.*left-pad@1\.0\.0/);
});

test('scoped packages, nested node_modules and a package that only occurs in a non-pnpm layout', () => {
  const bundle = bundleText(
    [
      '// ../../node_modules/.pnpm/@alcalzone+ansi-tokenize@0.3.2/node_modules/@alcalzone/ansi-tokenize/build/a.js',
      'const a = 1;',
      '// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/node_modules/inner/index.js',
      'const b = 1;',
    ].join('\n'),
  );
  const dir = makeApp({
    bundle,
    licenses: licenseText(['ink@8.0.0', '@alcalzone/ansi-tokenize@0.3.2', 'inner@1.0.0']),
  });
  // the nested package's version cannot be read from the layout: refuse rather than guess
  assertProblem(problems(dir), /cannot tell the version of inner/);
});

test('fails without a shebang and when the file is not executable', () => {
  assertProblem(
    problems(makeApp({ bundle: bundleText().replace('#!/usr/bin/env node\n', '') })),
    /shebang/,
  );
  if (process.platform !== 'win32')
    assertProblem(problems(makeApp({ mode: 0o644 })), /not executable/);
});

test('fails on a source map comment, a .map file or any other file in dist/', () => {
  assertProblem(
    problems(makeApp({ bundle: bundleText('//# sourceMappingURL=frapto.mjs.map') })),
    /source map/,
  );
  const dir = makeApp();
  writeFileSync(join(dir, 'dist', 'frapto.mjs.map'), '{}');
  assertProblem(problems(dir), /source map file/);
  const dir2 = makeApp();
  writeFileSync(join(dir2, 'dist', 'chunk-abc.mjs'), '');
  assertProblem(problems(dir2), /unexpected file in dist\/: chunk-abc\.mjs/);
});

test('the optional bun binary next to the bundle is not a problem', () => {
  const dir = makeApp();
  writeFileSync(join(dir, 'dist', 'frapto-bin'), 'x');
  assert.deepEqual(problems(dir), []);
});

test('fails on an absolute path of the build machine (checkout, home, /home/x, /Users/x, /root)', () => {
  const dir = makeApp();
  const withPath = (p) => makeApp({ bundle: bundleText(`const p = "${p}";`) });
  assertProblem(problems(withPath('/home/alice/src/frapto/x.ts')), /absolute path/);
  assertProblem(problems(withPath('/Users/bob/code/x.ts')), /absolute path/);
  assertProblem(problems(withPath('/root/.cache/x')), /absolute path/);
  assertProblem(problems(withPath('C:\\\\Users\\\\carol\\\\x.ts')), /absolute path/);
  const here = makeApp({ bundle: bundleText(`const p = "${dir}/dist";`) });
  assertProblem(problems(here, { forbidPaths: [dir] }), /absolute path/);
  // a relative module path in a region comment is fine
  assert.deepEqual(problems(makeApp()), []);
});

test('fails on eval and new Function outside the documented grep worker', () => {
  for (const extra of [
    'const f = new Function("return 1");',
    'const f = Function("return 1");',
    'const r = eval("1+1");',
    'const r = (0, eval)("1+1");',
    'const w = new Worker(src, { eval: true });',
    'const c = (() => {}).constructor("return this")();',
    'import vm from "node:vm";\nvm.runInNewContext("1");',
    'import { Script } from "node:vm";',
  ]) {
    assertProblem(problems(makeApp({ bundle: bundleText(extra) })), /dynamic code/);
  }
});

test('the documented grep worker is allowed only once and only in grep.ts', () => {
  assert.deepEqual(problems(makeApp()), []);
  // twice in grep.ts
  assertProblem(
    problems(
      makeApp({
        bundle: bundleText().replace(REGION_INK, 'const again = { eval: true };\n' + REGION_INK),
      }),
    ),
    /dynamic code/,
  );
  // once, but in another module
  const bundle = bundleText()
    .replace('const workerOptions = { eval: true, env: {} };', '')
    .replace(REGION_INK, REGION_INK + '\nconst other = { eval: true };');
  assertProblem(problems(makeApp({ bundle })), /dynamic code/);
  // and not at all: the allow-list entry is a requirement too (a worker that does not run is a broken grep)
  assertProblem(
    problems(makeApp({ bundle: bundleText().replace('eval: true, ', '') })),
    /documented dynamic code .* not found/,
  );
});

test('words that only look like eval or Function are not flagged', () => {
  const extra = [
    'const exe = "eval";',
    'if (exe === "eval") process.exitCode ??= 0;',
    'const tooLong = "x".startsWith("eval ");',
    'function wrapMeasureFunction(measureFunction) { return measureFunction(); }',
    'const re = new RegExp("^(?:\\\\s*at )?(?:eval at ([^ ]+))$");',
  ].join('\n');
  assert.deepEqual(problems(makeApp({ bundle: bundleText(extra) })), []);
});

test('fails when development-only or test code is in the bundle', () => {
  for (const region of [
    '// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/build/devtools.js',
    '// ../../node_modules/.pnpm/react-devtools-core@6.1.2/node_modules/react-devtools-core/index.js',
    '// ../src/testing.ts',
    '// ../../packages/relay-testkit/src/fakeRelay.ts',
    '// ../src/main.test.ts',
    '// ../e2e/helpers.ts',
    '// ../../node_modules/.pnpm/vitest@5.1.2/node_modules/vitest/dist/index.js',
  ]) {
    assertProblem(problems(makeApp({ bundle: bundleText(`${region}\nconst x = 1;`) })), /dev-only/);
  }
});

test('fails on the development JSX runtime and on react development builds', () => {
  for (const extra of [
    'const e = jsxDEV("div", {}, void 0, false, {}, this);',
    'import { jsxDEV } from "react/jsx-dev-runtime";',
    '// ../../node_modules/.pnpm/react@19.3.1/node_modules/react/cjs/react.development.js',
  ]) {
    assertProblem(problems(makeApp({ bundle: bundleText(extra) })), /development build|dev-only/);
  }
});

test('fails when process.env.NODE_ENV is left in the bundle (it must be fixed at build time)', () => {
  assertProblem(
    problems(makeApp({ bundle: bundleText('if (process.env.NODE_ENV !== "production") x();') })),
    /NODE_ENV/,
  );
});

test('manifest: bin, engines, no install scripts, files', () => {
  assertProblem(
    problems(makeApp({ manifest: { bin: { frapto: 'dist/other.mjs' } } })),
    /package\.json: bin/,
  );
  assertProblem(problems(makeApp({ manifest: { bin: undefined } })), /package\.json: bin/);
  assertProblem(problems(makeApp({ manifest: { engines: undefined } })), /package\.json: engines/);
  assertProblem(
    problems(makeApp({ manifest: { engines: { node: '>=18' } } })),
    /package\.json: engines/,
  );
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assertProblem(
      problems(makeApp({ manifest: { scripts: { [hook]: 'node x.js' } } })),
      new RegExp(`package\\.json: scripts\\.${hook}`),
    );
  }
  assertProblem(problems(makeApp({ manifest: { files: undefined } })), /package\.json: files/);
  assertProblem(
    problems(makeApp({ manifest: { dependencies: { ink: '8.0.0' } } })),
    /package\.json: dependencies/,
  );
});

test('npm pack lists exactly dist/frapto.mjs, LICENSE, NOTICE, README.md, THIRD_PARTY_LICENSES.txt, package.json', () => {
  const dir = makeApp();
  writeFileSync(join(dir, 'dist', 'frapto.mjs.map'), '{}');
  writeFileSync(join(dir, 'dist', 'frapto-bin'), 'x');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'main.ts'), '');
  writeFileSync(join(dir, '.env'), 'X=1');
  const list = checkBundle({ appDir: dir, env: {} });
  assert.ok(!list.some((p) => /npm pack/.test(p)), list.join('\n'));
  // a files list that is too wide ships the map, the binary, the sources
  const wide = makeApp({
    manifest: {
      files: ['dist', 'src', 'LICENSE', 'NOTICE', 'README.md', 'THIRD_PARTY_LICENSES.txt'],
    },
  });
  writeFileSync(join(wide, 'dist', 'frapto.mjs.map'), '{}');
  mkdirSync(join(wide, 'src'));
  writeFileSync(join(wide, 'src', 'main.ts'), '');
  assertProblem(
    checkBundle({ appDir: wide, env: {} }),
    /npm pack would publish unexpected file.*src\/main\.ts/,
  );
  // and one that is too narrow forgets the licences
  const narrow = makeApp({ manifest: { files: ['dist/frapto.mjs'] } });
  assertProblem(checkBundle({ appDir: narrow, env: {} }), /npm pack does not include.*LICENSE/);
  assertProblem(
    checkBundle({ appDir: narrow, env: {} }),
    /npm pack does not include.*THIRD_PARTY_LICENSES\.txt/,
  );
});

test('the command line: exit 1 and one line per problem on stderr, exit 0 when clean', () => {
  const good = makeApp();
  const ok = spawnSync(process.execPath, [script, '--app', good, '--no-pack'], {
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);
  const bad = makeApp({ bundle: bundleText('import x from "left-pad";') });
  const r = spawnSync(process.execPath, [script, '--app', bad, '--no-pack'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /check-cli-bundle: .*left-pad/);
  const missing = spawnSync(process.execPath, [script, '--app', join(good, 'nope')], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /not built|cannot read/);
});

test('refuses to look at a bundle that does not exist', () => {
  const dir = makeApp();
  rmSync(join(dir, 'dist', 'frapto.mjs'));
  assertProblem(problems(dir), /dist\/frapto\.mjs: cannot read/);
});
