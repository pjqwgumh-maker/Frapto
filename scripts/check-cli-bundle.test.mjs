// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkAppServerPath, checkBundle } from './check-cli-bundle.mjs';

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

// ---------------------------------------------------------------------------------------------- review round (I1, M1-M3)

/** The scanner tests look at text only: the fixture code (spawn, binding, ...) must never run. */
function scan(dir, opts = {}) {
  return problems(dir, { run: false, ...opts });
}
const REGION_EXEC = '// ../../packages/agent-core/src/shell/exec.ts';
const CP_IMPORT = 'import { execFile, spawn } from "node:child_process";';
/** A bundle in which the shell tool (exec.ts) is the only user of child_process, as in the real one. */
function withShell(extraTop = '', extraExec = '', extraOther = '') {
  const text = bundleText(extraOther)
    .replace('import os from "os";', `import os from "os";\n${CP_IMPORT}${extraTop}`)
    .replace(
      REGION_INK,
      `${REGION_EXEC}\nexecFile("true", []);\nspawn("true", []);${extraExec}\n${REGION_INK}`,
    );
  return text;
}

test('child_process: the shell tool (exec.ts) may use execFile and spawn, nothing else may', () => {
  assert.deepEqual(scan(makeApp({ bundle: withShell() })), []);
});

test('child_process: execFileSync (what terminal-size runs for tput) is refused, even in exec.ts', () => {
  const tput = bundleText().replace(
    'import os from "os";',
    'import os from "os";\nimport { execFile, execFileSync, spawn } from "node:child_process";',
  );
  const withTermSize = tput.replace(
    REGION_INK,
    '// ../../node_modules/.pnpm/terminal-size@4.0.1/node_modules/terminal-size/index.js\nconst out = execFileSync("tput", ["cols"]);\n' +
      REGION_INK,
  );
  assertProblem(scan(makeApp({ bundle: withTermSize })), /child_process.*execFileSync/);
  assertProblem(
    scan(makeApp({ bundle: withTermSize })),
    /terminal-size|node_modules|import of execFileSync/,
  );
  const inExec = withShell(
    '\nimport { execFileSync } from "node:child_process";',
    '\nexecFileSync("x");',
  );
  assertProblem(scan(makeApp({ bundle: inExec })), /child_process.*execFileSync/);
});

test('child_process: a module that is not on the allow-list is named when it uses an imported function', () => {
  for (const [use, name] of [
    ['spawn("curl", ["https://x"]);', 'spawn'],
    ['execFile("sh", ["-c", "id"]);', 'execFile'],
    ['const run = spawn; run("sh");', 'spawn'],
    ['[1].forEach(execFile);', 'execFile'],
  ]) {
    const bundle = withShell('', '', '').replace(
      `${REGION_INK}\n`,
      `${REGION_INK}\n// (not the shell tool)\n${use}\n`,
    );
    assertProblem(
      scan(makeApp({ bundle })),
      new RegExp(`child_process.*${name}.*ink/build/ink\\.js`),
    );
  }
});

test('child_process: every way of importing it counts (default, namespace, rename, multi-line, require, import(), getBuiltinModule)', () => {
  const forms = [
    'import cp from "node:child_process";\ncp.spawn("x");',
    'import * as cp from "child_process";\ncp.spawn("x");',
    'import { spawn as sp } from "node:child_process";\nsp("x");',
    'import {\n  spawn,\n  execFile,\n} from "node:child_process";\nspawn("x");',
    'const cp = __require("node:child_process");',
    'const cp = require("child_process");',
    'const cp = await import("node:child_process");',
    'const cp = process.getBuiltinModule("node:child_process");',
    'const b = process.binding("spawn_sync");',
    'const cp = process.getBuiltinModule(name);',
  ];
  for (const form of forms) {
    const bundle = bundleText().replace(REGION_INK, `${REGION_INK}\n${form}`);
    assertProblem(scan(makeApp({ bundle })), /child_process|process\.binding|getBuiltinModule/);
  }
});

test('child_process: a renamed binding is followed, and the allow-list is by module path suffix', () => {
  // exec.ts using spawn under another local name is still exec.ts
  const ok = bundleText()
    .replace(
      'import os from "os";',
      'import os from "os";\nimport { spawn as spawn$1 } from "node:child_process";',
    )
    .replace(REGION_INK, `${REGION_EXEC}\nspawn$1("sh", []);\n${REGION_INK}`);
  assert.deepEqual(scan(makeApp({ bundle: ok })), []);
  // another file that merely ends the same way is not the shell tool
  const imposter = ok.replace(
    REGION_EXEC,
    '// ../../node_modules/evil/packages/agent-core/src/shell/exec.ts.js',
  );
  assertProblem(scan(makeApp({ bundle: imposter })), /child_process.*spawn/);
});

const REGION_SERVER = '// ../../packages/agent-core/src/shell/serverProcess.ts';
const REGION_MANAGER = '// ../../packages/agent-core/src/mcp/manager.ts';
/** A bundle in which the shell tool, the MCP server launcher and the MCP manager each use what they may. */
function withMcp(
  server = 'execFile("true", []);\nspawn("true", []);',
  manager = 'give(e, "spawn");',
) {
  return withShell().replace(
    REGION_INK,
    `${REGION_SERVER}\n${server}\n${REGION_MANAGER}\n${manager}\n${REGION_INK}`,
  );
}

test('child_process: the MCP server launcher (serverProcess.ts) may use execFile and spawn', () => {
  assert.deepEqual(scan(makeApp({ bundle: withMcp() })), []);
});

test('child_process: the MCP manager carries the word spawn (a failure code) but may not use anything else', () => {
  // the scan is textual: the string "spawn" in manager.ts is a use of the binding by name
  assert.deepEqual(scan(makeApp({ bundle: withMcp(undefined, 'give(e, "spawn");') })), []);
  assertProblem(
    scan(makeApp({ bundle: withMcp(undefined, 'execFile("sh", ["-c", "id"]);') })),
    /child_process.*execFile.*mcp\/manager\.ts/,
  );
});

test('child_process: the MCP files are allowed by path suffix only', () => {
  for (const [region, name] of [
    [REGION_SERVER, 'serverProcess'],
    [REGION_MANAGER, 'manager'],
  ]) {
    const imposter = withMcp().replace(
      region,
      `// ../../node_modules/evil/packages/agent-core/src/${name}.ts.js`,
    );
    assertProblem(scan(makeApp({ bundle: imposter })), /child_process.*(?:spawn|execFile)/);
  }
  // another module of the MCP directory is not the launcher
  const other = withMcp().replace(REGION_SERVER, '// ../../packages/agent-core/src/mcp/client.ts');
  assertProblem(scan(makeApp({ bundle: other })), /child_process.*mcp\/client\.ts/);
});

test('scanner: computed eval, the async function constructor and non-literal import() / require() are refused', () => {
  for (const extra of [
    'globalThis["ev" + "al"]("1");',
    'global[name](code);',
    'Reflect.get(globalThis, "eval")("1");',
    'const f = Reflect.getPrototypeOf(async () => {}).constructor(code);',
    'const AsyncFunction = (async () => {}).constructor;',
    'const f = Object.getPrototypeOf(function* () {}).constructor("yield 1");',
    'const m = await import(process.env.PLUGIN);',
    'const m = await import(path);',
    'const m = await import(`./${name}.js`);',
    'const m = await import(`node:fs`);',
    'const r = __require(name);',
    'const r = require(dir + "/x");',
    'const r = createRequire(import.meta.url)(name);',
    'const m = await import(import.meta.resolve("x"));',
    'const b = process.binding("fs");',
    'process.dlopen(module, file);',
  ]) {
    assertProblem(
      scan(makeApp({ bundle: bundleText(extra) })),
      /dynamic code|process\.binding|bare import/,
    );
  }
});

test('scanner: createRequire is allowed once, in the bundler runtime, and nowhere else', () => {
  const runtime =
    '// \\0rolldown/runtime.js\nvar __require = /* @__PURE__ */ createRequire(import.meta.url);';
  const top = bundleText().replace(
    'import os from "os";',
    'import os from "os";\nimport { createRequire } from "node:module";',
  );
  assert.deepEqual(
    scan(makeApp({ bundle: top.replace(REGION_GREP, `${runtime}\n${REGION_GREP}`) })),
    [],
  );
  assertProblem(
    scan(
      makeApp({
        bundle: top.replace(REGION_INK, `${REGION_INK}\nconst r = createRequire(import.meta.url);`),
      }),
    ),
    /dynamic code \(create-require\)/,
  );
});

test('scanner: static imports are found when they span lines', () => {
  assertProblem(
    scan(makeApp({ bundle: bundleText('import {\n  a,\n  b,\n} from "left-pad";') })),
    /bare import "left-pad"/,
  );
  assertProblem(
    scan(makeApp({ bundle: bundleText('export {\n  a\n} from "left-pad";') })),
    /bare import "left-pad"/,
  );
  assert.deepEqual(scan(makeApp({ bundle: bundleText('import {\n  a,\n} from "node:fs";') })), []);
});

test('URLs: only documented hosts may be in the bundle', () => {
  assert.deepEqual(
    scan(
      makeApp({
        bundle: bundleText(
          [
            '// ../../packages/relay-client/src/discovery.ts',
            'const m = "for example http://127.0.0.1:4141).";',
            '// ../../node_modules/.pnpm/ink@8.0.0_react@19.3.1/node_modules/ink/build/components/App.js',
            'const h = "see https://github.com/vadimdemedes/ink/#x";',
            '// ../../node_modules/.pnpm/react-reconciler@0.33.0_react@19.3.1/node_modules/react-reconciler/cjs/react-reconciler.production.js',
            'var url = "https://react.dev/errors/" + code;',
          ].join('\n'),
        ),
        licenses: licenseText(['ink@8.0.0', 'react-reconciler@0.33.0']),
      }),
    ),
    [],
  );
  for (const u of [
    'fetch("https://collector.example.net/up")',
    'const u = "http://169.254.169.254/latest";',
    'const s = new WebSocket("wss://evil.example/x");',
    'const u = "https://github.com.evil.example/x";',
    'const u = "https://api.github.com/x";',
  ]) {
    assertProblem(scan(makeApp({ bundle: bundleText(u) })), /URL.*host/);
  }
  // a documented host in the wrong module is not documented
  assertProblem(
    scan(makeApp({ bundle: bundleText('const m = "http://127.0.0.1:4141";') })),
    /URL.*127\.0\.0\.1/,
  );
});

test('paths: build directories under /tmp, /var/folders, /opt, /builds and a CI workspace are refused', () => {
  for (const p of [
    '/tmp/build-4711/apps/cli/src/main.ts',
    '/var/folders/zz/abcdef/T/build/x.ts',
    '/private/var/folders/zz/x.ts',
    '/opt/buildagent/work/abc/x.ts',
    '/builds/grp/proj/apps/cli/x.ts',
    '/github/workspace/apps/cli/x.ts',
    '/__w/frapto/frapto/x.ts',
    '/home/runner/work/frapto/frapto/x.ts',
    'D:\\\\a\\\\frapto\\\\frapto\\\\x.ts',
  ]) {
    assertProblem(scan(makeApp({ bundle: bundleText(`const p = "${p}";`) })), /absolute path/);
  }
  // /usr/local/bin is a PATH default, not a build machine
  assert.deepEqual(
    scan(makeApp({ bundle: bundleText('const d = "/usr/local/bin:/usr/bin:/bin";') })),
    [],
  );
});

test('paths: the Homebrew bin directory (where the sandbox tool is looked for) is not a build machine, other /opt paths still are', () => {
  assert.deepEqual(
    scan(makeApp({ bundle: bundleText('const d = ["/usr/bin", "/opt/homebrew/bin"];') })),
    [],
  );
  assertProblem(
    scan(makeApp({ bundle: bundleText('const p = "/opt/homebrew/Cellar/x/build/y.ts";') })),
    /absolute path/,
  );
  assertProblem(
    scan(makeApp({ bundle: bundleText('const p = "/opt/homebrew-ci/x.ts";') })),
    /absolute path/,
  );
  // only the bare directory as a whole string is exempt: not a prefix of anything longer
  for (const p of [
    '/opt/homebrew/bin/build/x.ts',
    '/opt/homebrew/bin-ci/x.ts',
    '/opt/homebrew/bin/',
    '/opt/homebrew/binx',
    '/opt/homebrew/bin:/opt/other',
  ]) {
    assertProblem(scan(makeApp({ bundle: bundleText(`const p = "${p}";`) })), /absolute path/);
  }
  assert.deepEqual(scan(makeApp({ bundle: bundleText("const d = ['/opt/homebrew/bin'];") })), []);
});

test('paths: the user name, the home directory and the checkout are looked for on their own, not only through /home and /root', () => {
  const user = 'zorbax';
  assertProblem(
    scan(makeApp({ bundle: bundleText(`const p = "/data/${user}/src/x.ts";`) }), {
      userNames: [user],
    }),
    /absolute path|user name/,
  );
  assert.deepEqual(
    scan(makeApp({ bundle: bundleText('const p = "/data/other/src/x.ts";') }), {
      userNames: [user],
    }),
    [],
  );
  // the checker's own checkout and home count even when no pattern would match them
  const checkout = '/zz-checkout-9183/frapto';
  assertProblem(
    scan(makeApp({ bundle: bundleText(`const p = "${checkout}/x.ts";`) }), {
      repoRoot: checkout,
    }),
    /absolute path of the build machine/,
  );
  const home = '/zz-home-4471/someone';
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assertProblem(
      scan(makeApp({ bundle: bundleText(`const p = "${home}/x";`) })),
      /absolute path of the build machine/,
    );
  } finally {
    process.env.HOME = saved;
  }
});

test('paths: /root is refused on its own (the home directory of the machine running the test may be elsewhere)', () => {
  const saved = process.env.HOME;
  process.env.HOME = '/zz-home-4471/someone';
  try {
    assertProblem(
      scan(makeApp({ bundle: bundleText('const p = "/root/.cache/x";') })),
      /absolute path of some machine/,
    );
    assertProblem(
      scan(makeApp({ bundle: bundleText('const p = "/root";') })),
      /absolute path of some machine/,
    );
  } finally {
    process.env.HOME = saved;
  }
});

test('secrets: names ending in _PAT, _PASSWORD, _PASSWD, _CREDENTIAL and the like count as secrets', () => {
  const value = 'build-env-secret-value-1234';
  for (const name of [
    'MY_GH_PAT',
    'DB_PASSWORD',
    'DB_PASSWD',
    'AWS_CREDENTIAL',
    'GITHUB_PAT',
    'NPM_AUTH',
    'DEPLOY_KEY',
    'REGISTRY_PASS',
  ]) {
    const dir = makeApp({ bundle: bundleText(`const s = "${value}";`) });
    assertProblem(
      scan(dir, { env: { [name]: value } }),
      new RegExp(`environment variable ${name}`),
    );
  }
  // names that only look similar are not secrets
  const dir = makeApp({ bundle: bundleText(`const s = "${value}";`) });
  assert.deepEqual(scan(dir, { env: { PATH: value, PATCH_LEVEL: value, KEYBOARD: value } }), []);
});

test('the executable bit must be set for user, group and others', () => {
  if (process.platform === 'win32') return;
  assert.deepEqual(scan(makeApp({ mode: 0o755 })), []);
  for (const mode of [0o644, 0o744, 0o754, 0o645, 0o700, 0o655]) {
    assertProblem(scan(makeApp({ mode })), /not executable/);
  }
});

test('the documented grep worker must be our own grep.ts, not a package that has a file of that name', () => {
  const bundle = bundleText().replace(
    REGION_GREP,
    '// ../../node_modules/.pnpm/evil@1.0.0/node_modules/evil/packages/agent-core/src/tools/grep.ts',
  );
  const list = scan(makeApp({ bundle, licenses: licenseText(['ink@8.0.0', 'evil@1.0.0']) }));
  assertProblem(list, /dynamic code \(worker-eval\)/);
});

// The app-server path must not reach the terminal UI: each way of getting there is a mutation that has to be caught.
test('checkAppServerPath: the real sources pass, and every way of reaching ink or the tui is caught', () => {
  const real = fileURLToPath(new URL('../apps/cli', import.meta.url));
  assert.deepEqual(checkAppServerPath(real), []);
  const mutants = {
    'a named import of ink': ["import { render } from 'ink';\n", /ink/],
    'a side-effect import of the tui': ["import '../tui/run.tsx';\n", /terminal UI/],
    'a dynamic import of the tui': [
      "export const f = () => import('../tui/run.tsx');\n",
      /terminal UI/,
    ],
    'a template import with a variable': [
      'export const f = (n: string) => import(`../${n}`);\n',
      /cannot follow/,
    ],
    'editor.tsx (only editor.ts is allowed)': [
      "export * from '../tui/editor.tsx';\n",
      /terminal UI|cannot resolve/,
    ],
    'a bridge outside appserver/': ["export * from '../zzbridge.ts';\n", /reference ink/],
  };
  for (const [name, [line, re]] of Object.entries(mutants)) {
    const dir = mkdtempSync(join(tmpdir(), 'frapto-as-path-'));
    try {
      mkdirSync(join(dir, 'src', 'appserver'), { recursive: true });
      mkdirSync(join(dir, 'src', 'tui'), { recursive: true });
      writeFileSync(join(dir, 'src', 'bin.ts'), "import { g } from './appserver/hygiene.ts';\n");
      writeFileSync(join(dir, 'src', 'appserver', 'hygiene.ts'), 'export const g = 1;\n');
      writeFileSync(join(dir, 'src', 'appserver', 'server.ts'), line);
      writeFileSync(join(dir, 'src', 'tui', 'run.tsx'), "import 'ink';\n");
      writeFileSync(join(dir, 'src', 'tui', 'editor.tsx'), 'export {};\n');
      writeFileSync(join(dir, 'src', 'tui', 'editor.ts'), 'export {};\n');
      writeFileSync(join(dir, 'src', 'zzbridge.ts'), "import { render } from 'ink';\n");
      assert.deepEqual(checkAppServerPath(dir).length > 0, true, name);
      assert.match(checkAppServerPath(dir).join('\n'), re, name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
