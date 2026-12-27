// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-cli-bundle.mjs [--app <dir>] [--no-pack] [--no-run] [--max-size <bytes>]
// Checks the built CLI artifact (apps/cli/dist/frapto.mjs and the package around it) and exits 1 with one line per
// problem. It never builds anything; run `pnpm build:cli` first. What it proves, and why each check exists:
//   - the bundle really is one self-contained file: no bare or relative import left, it starts with a node shebang, is
//     executable, and `--version` / `--help` work from a copy of it alone in an empty directory (no node_modules,
//     no neighbouring file);
//   - nothing from the build machine or the build environment is inside: no absolute path of the checkout or home, no
//     token-like string, no value of a secret-looking build environment variable, no source map;
//   - no development or test code ships: devtools, the test helpers, the fake relay, test files, the development
//     build of react / the JSX runtime, and no `process.env.NODE_ENV` left to decide that at run time;
//   - code built from strings at run time (eval, new Function, vm, a Worker started with eval) only where documented;
//   - the third-party licences file lists exactly the packages the bundle contains (and the NOTICE check lives in
//     check-notice.mjs --cli-bundle);
//   - the package manifest is safe to pack (bin, engines, no install scripts, no runtime dependencies) and
//     `npm pack` would publish exactly the six expected files.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  childProcessSites,
  dynamicCodeSites,
  externalImports,
  isOwnModule,
  listedPackages,
  moduleRegions,
  thirdPartyPackages,
  urlHosts,
} from './cli-bundle-lib.mjs';

const defaultRepoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The size budget of dist/frapto.mjs in bytes. Measured on 2026-12-26 with vite 8.4.4 (rolldown), unminified, with
 * Ink 8.0.0, React 19.3.1 and the yoga wasm inlined as base64: see `pnpm build:cli`. The budget is the measured size
 * plus about 15 %, so that a normal change fits and an accidental dependency (a second copy of a parser, a locale
 * table) does not. Raise it deliberately, in the commit that explains why.
 * 1_700_000 -> 1_850_000: `frapto app-server` (the server, the protocol package, the process wiring) went from
 * unreferenced to part of the program, about 150 kB of our own code; no new third-party package came with it.
 * 1_850_000 -> 1_950_000: the MCP client (definition clean-up, the JSON-RPC peer, the manager with its reconnect and
 * pinning), the server launcher (`shell/serverProcess.ts`) and the sandbox profile code went from unreferenced to part of
 * the program when `compose` started registering MCP servers (measured 1_888_060 bytes); no new third-party package.
 * 1_950_000 stays (Task 12b): the exit paths, the non-interactive refusal and the system-prompt section for MCP tools added
 * about 4 kB of our own code; measured 1_903_183 bytes with the review fixes of Tasks 11b-12a (1_899_152 before this task),
 * so the budget is 2.5 % above the size.
 * 1_950_000 -> 2_000_000 (Task 15): the media tools (generate_image / generate_video, the output-directory and download
 * code, the session ledger, the video wait loop) went from unreferenced to part of the program when `compose` started
 * registering them: about 62 kB of our own code, no new third-party package; measured 1_965_829 bytes after the review fixes, so
 * the budget is 1.7 % above the size (2_000_000 not 2_050_000: the review asked for at most 3 % of slack). apps/cli/src/bundle.test.ts keeps the size under the budget and the budget
 * within 6 % of the size.
 */
export const MAX_BUNDLE_SIZE = 2_000_000;

/** What `npm pack` may publish, and must publish: nothing else. */
export const PACK_FILES = [
  'LICENSE',
  'NOTICE',
  'README.md',
  'THIRD_PARTY_LICENSES.txt',
  'dist/frapto.mjs',
  'package.json',
];

const INSTALL_HOOKS = [
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'preprepare',
  'postprepare',
  'prepublish',
];

/** Strings that look like a credential. Patterns, not secrets: the redactor's own regexes do not match them. */
const TOKEN_PATTERNS = [
  ['a Frapto relay token', /\bfrl_[0-9A-Za-z]{20,}/],
  ['an API key (sk-...)', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ['an AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['a JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a bearer credential', /\bBearer [A-Za-z0-9._~+/=-]{24,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\\nA-Za-z0-9+/=\s]{40,}/],
];

/** Environment variable names whose values must not be in the bundle. */
const SECRET_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|(?:^|[_-])(?:PAT|PASS|AUTH|KEY)(?:$|[_-]))/i;

/** Absolute paths of someone's machine (relative module paths in region comments are fine). */
const PATH_PATTERNS = [
  /(?<![\w.])\/(?:home|Users)\/[A-Za-z0-9._-]+\//,
  /(?<![\w.])\/root(?:\/|(?=["'`\s]))/,
  // build directories: temporary directories, CI workspaces and agents (`/usr/...` and `/etc/...` are not listed:
  // they name tools of every machine, not this one; nor does `/opt/homebrew/bin`, where the shell sandbox tool is looked for)
  /(?<![\w.:/])\/(?:tmp|var\/folders|private\/var|opt(?!\/homebrew\/bin["'`])|builds?|workspaces?|github\/workspace|__w|runner|srv|mnt|actions-runner|buildkite|jenkins|circleci|drone)\/[A-Za-z0-9._-]+/,
  /\b[A-Za-z]:\\{1,2}(?:Users|a|actions-runner|agent|builds?|workspace|work|projects|src|repos?|dev)\\{1,2}[A-Za-z0-9._ -]+\\/,
];

/**
 * Code built from strings at run time that is allowed, with its reason. An entry is a requirement as well as a
 * permission: the documented use must be there exactly `count` times (a grep whose worker is gone is a broken grep).
 */
export const DYNAMIC_CODE_ALLOWED = [
  {
    id: 'worker-eval',
    module: 'packages/agent-core/src/tools/grep.ts',
    count: 1,
    why: 'the grep tool runs the model-supplied regular expression in a worker thread started from a source string, so that a catastrophic pattern can be terminated',
  },
  {
    id: 'create-require',
    module: 'rolldown/runtime.js',
    runtime: true,
    optional: true, // a bundle without CommonJS packages has none
    count: 1,
    why: 'the bundler runtime builds its `__require` for the CommonJS modules in the bundle (literal specifiers only, checked above)',
  },
];

/**
 * Who may start processes. The CLI's shell tool (exec.ts) runs commands with execFile / spawn and kills a process tree
 * with execFile; nothing else in the bundle may import child_process or use what was imported. In particular
 * `execFileSync`: terminal-size (a dependency of Ink) runs `tput` / `resize` with it, with the whole environment
 * (the relay token among it); the build replaces terminal-size by a stub (see vite.config.ts) and this check keeps it so.
 */
export const CHILD_PROCESS_ALLOWED = [
  {
    module: 'packages/agent-core/src/shell/exec.ts',
    names: ['execFile', 'spawn'],
    why: 'the shell tool starts the model-requested commands (with a scrubbed environment) and kills their process tree',
  },
  {
    module: 'packages/agent-core/src/shell/serverProcess.ts',
    names: ['execFile', 'spawn'],
    why: 'the MCP server launcher starts the servers the person configured (an argv, never a shell string; scrubbed environment; optionally inside the sandbox) and kills their process group',
  },
];

/**
 * http(s) / ws(s) URLs with a literal host that may be in the bundle: documentation and example text in messages. The
 * CLI connects to the relay the user configures, never to a fixed host, so any other literal host is a finding.
 */
export const URL_HOSTS_ALLOWED = [
  {
    host: '127.0.0.1',
    module: /(?:^|\/)packages\/relay-client\/src\/discovery\.ts$/,
    why: 'an example address in an error message',
  },
  {
    host: 'github.com',
    module: /\/node_modules\/ink\/build\/components\/(?:App|Static)\.js$/,
    why: 'links in Ink error messages and documentation comments',
  },
  {
    host: 'react.dev',
    module: /\/node_modules\/react-reconciler\/cjs\/react-reconciler\.production\.js$/,
    why: 'the minified-error URL React builds for a message; it is only printed',
  },
];

/** Module paths (as the bundler writes them) that must not be in a shipped bundle. */
const DEV_ONLY_MODULES = [
  [
    /(^|\/)devtools(\.|-|\/)|devtools-window-polyfill|is-devtools-reachable|react-devtools/i,
    'React devtools',
  ],
  [/(^|\/)src\/testing\.[cm]?[jt]sx?$/, 'the test helpers (testing.ts)'],
  [/relay-testkit/, 'the test kit (fake relay and upstream)'],
  [/\.(?:test|spec|e2e\.test)\.[cm]?[jt]sx?$/, 'a test file'],
  [/(^|\/)e2e\//, 'an end-to-end test file'],
  [
    /\/node_modules\/(?:\.pnpm\/)?(?:@?vitest|vite@|ink-testing-library|jsdom|playwright)/,
    'a test or build tool',
  ],
  [/\.development\.[cm]?js$|jsx-dev-runtime/, 'a development build'],
];

function userInfoName() {
  try {
    return userInfo().username;
  } catch {
    return ''; // no passwd entry for this uid
  }
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function checkManifest(manifest) {
  const problems = [];
  const bin = manifest.bin;
  if (
    typeof bin !== 'object' ||
    bin === null ||
    bin.frapto !== 'dist/frapto.mjs' ||
    Object.keys(bin).length !== 1
  ) {
    problems.push('package.json: bin must be exactly { "frapto": "dist/frapto.mjs" }');
  }
  const range = manifest.engines?.node;
  const major = typeof range === 'string' ? /^>=\s*(\d+)/.exec(range)?.[1] : undefined;
  if (major === undefined || Number(major) < 22) {
    problems.push(
      `package.json: engines.node must be ">=22.12" or newer, got ${JSON.stringify(range)}`,
    );
  }
  if (!Array.isArray(manifest.files)) {
    problems.push('package.json: files must be a list (without it npm publishes everything)');
  }
  for (const hook of INSTALL_HOOKS) {
    if (manifest.scripts && Object.hasOwn(manifest.scripts, hook)) {
      problems.push(
        `package.json: scripts.${hook} is not allowed (the CLI installs without running anything)`,
      );
    }
  }
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundleDependencies',
    'bundledDependencies',
  ]) {
    if (manifest[field] !== undefined) {
      problems.push(
        `package.json: ${field} must be absent: everything the CLI needs is in dist/frapto.mjs (build-time packages belong in devDependencies)`,
      );
    }
  }
  return problems;
}

function checkDist(distDir) {
  const problems = [];
  let names = [];
  try {
    names = readdirSync(distDir);
  } catch {
    return problems;
  }
  for (const n of names.sort()) {
    if (n === 'frapto.mjs') continue;
    if (n.endsWith('.map')) {
      problems.push(`source map file in dist/: ${n} (it would carry source paths and code)`);
    } else if (n === 'frapto-bin' || n.startsWith('frapto-bin.')) {
      continue; // the optional bun binary and its licences: never part of the npm package
    } else {
      problems.push(`unexpected file in dist/: ${n} (the CLI is the single file frapto.mjs)`);
    }
  }
  return problems;
}

function checkContents(text, { appDir, env, forbidPaths, repoRoot, userNames }) {
  const problems = [];
  const regions = moduleRegions(text);

  if (!text.startsWith('#!/usr/bin/env node\n')) {
    problems.push('dist/frapto.mjs: it must start with the shebang line "#!/usr/bin/env node"');
  }
  if (/\/\/[#@] sourceMappingURL=/.test(text)) {
    problems.push(
      'dist/frapto.mjs: a source map comment is present (source maps would leak the build machine paths)',
    );
  }

  for (const imp of externalImports(text)) {
    const what = imp.kind === 'relative' ? 'relative import' : 'bare import';
    problems.push(
      `dist/frapto.mjs line ${imp.line}: ${what} "${imp.spec}" (${imp.kind}): the bundle must load nothing but node built-ins`,
    );
  }

  for (const [what, re] of TOKEN_PATTERNS) {
    const m = re.exec(text);
    if (m) problems.push(`dist/frapto.mjs: token-like string (${what}) at offset ${m.index}`);
  }
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_NAME.test(name) && typeof value === 'string' && value.length >= 12) {
      if (text.includes(value)) {
        problems.push(
          `dist/frapto.mjs: the value of the build environment variable ${name} is in the bundle`,
        );
      }
    }
  }

  const literal = new Set();
  for (const p of [...forbidPaths, appDir, repoRoot, homedir(), process.cwd()]) {
    if (!p) continue;
    literal.add(resolve(p));
    try {
      literal.add(realpathSync(p));
    } catch {
      // a path that no longer exists still must not be in the bundle
    }
  }
  for (const p of literal) {
    if (p.length > 4 && p !== tmpdir() && text.includes(p)) {
      problems.push(`dist/frapto.mjs: absolute path of the build machine: ${p}`);
    }
  }
  for (const re of PATH_PATTERNS) {
    const m = re.exec(text);
    if (m) problems.push(`dist/frapto.mjs: absolute path of some machine: ${JSON.stringify(m[0])}`);
  }
  for (const name of new Set(userNames)) {
    if (name.length < 3) continue;
    const m = new RegExp(`[/\\\\]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\]`).exec(text);
    if (m) {
      problems.push(
        `dist/frapto.mjs: absolute path of some machine (the build user name ${JSON.stringify(name)}): ${JSON.stringify(
          text
            .slice(Math.max(0, m.index - 10), m.index + name.length + 12)
            .split('\n')
            .join(' '),
        )}`,
      );
    }
  }

  // Dynamic code: everything found must be covered by an allow-list entry, and every entry must be found.
  const left = DYNAMIC_CODE_ALLOWED.map((a) => ({ ...a, used: 0 }));
  for (const site of dynamicCodeSites(text, regions)) {
    const entry = left.find(
      (a) =>
        a.id === site.id &&
        (a.runtime ? site.module === `\\0${a.module}` : isOwnModule(site.module, a.module)) &&
        a.used < a.count,
    );
    if (entry) {
      entry.used++;
      continue;
    }
    problems.push(
      `dist/frapto.mjs line ${site.line}: dynamic code (${site.id}) in ${site.module}: ${JSON.stringify(site.snippet)}`,
    );
  }
  for (const a of left) {
    if (a.used < a.count && !a.optional) {
      problems.push(
        `dist/frapto.mjs: documented dynamic code ${a.id} in ${a.module} not found (${a.why})`,
      );
    }
  }

  // Processes: see CHILD_PROCESS_ALLOWED.
  const allowedNames = new Set(CHILD_PROCESS_ALLOWED.flatMap((a) => a.names));
  const allowedWhere = CHILD_PROCESS_ALLOWED.map(
    (a) => `${a.names.join(', ')} in ${a.module}`,
  ).join('; ');
  for (const site of childProcessSites(text, regions)) {
    const mayUse = CHILD_PROCESS_ALLOWED.some(
      (a) => a.names.includes(site.name) && isOwnModule(site.module, a.module),
    );
    if (site.kind === 'import' && !allowedNames.has(site.name)) {
      problems.push(
        `dist/frapto.mjs line ${site.line}: child_process: ${site.name} is imported (allowed only: ${allowedWhere})`,
      );
    } else if (site.kind === 'use' && !mayUse) {
      problems.push(
        `dist/frapto.mjs line ${site.line}: child_process.${site.name} used in ${site.module} (allowed only: ${allowedWhere})`,
      );
    } else if (site.kind === 'other') {
      problems.push(
        `dist/frapto.mjs line ${site.line}: child_process loaded through ${site.name} in ${site.module} (only static imports of ${allowedWhere} are allowed)`,
      );
    }
  }
  for (const u of urlHosts(text, regions)) {
    if (!URL_HOSTS_ALLOWED.some((a) => a.host === u.host && a.module.test(u.module))) {
      problems.push(
        `dist/frapto.mjs line ${u.line}: URL with the host ${u.host} in ${u.module} (not on the list of documented hosts)`,
      );
    }
  }

  const seen = new Set();
  for (const r of regions) {
    for (const [re, what] of DEV_ONLY_MODULES) {
      if (re.test(r.path) && !seen.has(r.path)) {
        seen.add(r.path);
        problems.push(
          `dist/frapto.mjs line ${r.line}: dev-only module in the bundle: ${r.path} (${what})`,
        );
      }
    }
  }
  if (/\bjsxDEV\b/.test(text) || /react\.development|react-jsx-dev-runtime/.test(text)) {
    problems.push(
      'dist/frapto.mjs: development build of react or its JSX runtime in the bundle (jsxDEV): the build ran with a development NODE_ENV',
    );
  }
  if (
    /process(?:\$\d+)?\.env\.NODE_ENV|process(?:\$\d+)?\.env\[\s*["']NODE_ENV["']\s*\]/.test(text)
  ) {
    problems.push(
      'dist/frapto.mjs: process.env.NODE_ENV is read at run time (it must be replaced by "production" at build time)',
    );
  }
  return problems;
}

function checkLicenses(text, licensesText) {
  const problems = [];
  const bundled = new Map();
  for (const p of thirdPartyPackages(text)) {
    if (p.version === null) {
      problems.push(
        `dist/frapto.mjs: cannot tell the version of ${p.name} from its path (${p.dir}): not a pnpm layout, so THIRD_PARTY_LICENSES.txt cannot be checked against it`,
      );
      continue;
    }
    bundled.set(`${p.name}@${p.version}`, p);
  }
  if (licensesText === undefined) {
    problems.push('THIRD_PARTY_LICENSES.txt: cannot read it (run `pnpm licenses:cli`)');
    return problems;
  }
  const listed = new Set(listedPackages(licensesText).map((p) => `${p.name}@${p.version}`));
  const missing = [...bundled.keys()].filter((k) => !listed.has(k));
  if (missing.length > 0) {
    problems.push(`THIRD_PARTY_LICENSES.txt is missing bundled package(s): ${missing.join(', ')}`);
  }
  const extra = [...listed].filter((k) => !bundled.has(k));
  if (extra.length > 0) {
    problems.push(
      `THIRD_PARTY_LICENSES.txt lists package(s) that are not in the bundle: ${extra.join(', ')}`,
    );
  }
  return problems;
}

function runBundle(bundlePath, version, nodeBin) {
  const problems = [];
  // Alone in an empty directory, with an empty environment: what a user who installed only this file has.
  const scratch = mkdtempSync(join(tmpdir(), 'check-cli-bundle-run-'));
  try {
    const copy = join(scratch, 'frapto.mjs');
    copyFileSync(bundlePath, copy);
    const home = join(scratch, 'home');
    mkdirSync(home);
    for (const flag of ['--version', '--help']) {
      const r = spawnSync(nodeBin, [copy, flag], {
        cwd: scratch,
        encoding: 'utf8',
        timeout: 30_000,
        env: { HOME: home, USERPROFILE: home, FRAPTO_HOME: join(home, 'frapto'), LANG: 'C' },
      });
      if (r.error || r.status !== 0) {
        const detail = r.error ? r.error.message : ((r.stderr || '').trim().split('\n')[0] ?? '');
        problems.push(
          `${flag} exited ${r.status ?? 'abnormally'} when run alone from an empty directory: ${detail}`,
        );
      } else if (flag === '--version' && r.stdout.trim() !== version) {
        problems.push(
          `--version printed ${JSON.stringify(r.stdout.trim())}, package.json says ${JSON.stringify(version)}`,
        );
      } else if (flag === '--help' && r.stdout.trim() === '') {
        problems.push('--help printed nothing');
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

function checkPack(appDir) {
  const problems = [];
  const scratch = mkdtempSync(join(tmpdir(), 'check-cli-bundle-npm-'));
  try {
    const r = spawnSync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts', '--logs-max=0'],
      {
        cwd: appDir,
        encoding: 'utf8',
        timeout: 60_000,
        shell: process.platform === 'win32',
        env: {
          PATH: process.env.PATH ?? '',
          HOME: scratch,
          USERPROFILE: scratch,
          npm_config_cache: join(scratch, 'cache'),
          npm_config_update_notifier: 'false',
          npm_config_audit: 'false',
          npm_config_fund: 'false',
        },
      },
    );
    let listed;
    try {
      listed = JSON.parse(r.stdout)[0].files.map((f) => f.path);
    } catch {
      problems.push(
        `npm pack --dry-run failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`,
      );
      return problems;
    }
    for (const f of listed) {
      if (!PACK_FILES.includes(f)) problems.push(`npm pack would publish unexpected file: ${f}`);
    }
    for (const f of PACK_FILES) {
      if (!listed.includes(f)) problems.push(`npm pack does not include ${f}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

/**
 * All problems of the artifact in `appDir` (apps/cli), as a list of lines; empty when it is good.
 * Options: `env` (the build environment, for the secret scan), `maxSize`, `run` (run the bundle), `pack` (npm pack),
 * `forbidPaths` (extra absolute paths that must not be in the bundle), `nodeBin`, `repoRoot` (this checkout) and
 * `userNames` (the names of the build user: default the account and the home directory's name).
 */
/** Every module specifier a source file names: `from 'x'`, `import 'x'`, `import('x')`, a template without `${}`. */
function specifiersOf(code) {
  const found = [];
  const unanalysable = [];
  for (const m of code.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*(['"`])([^'"`\n]+)\1/g))
    found.push(m[2]);
  for (const m of code.matchAll(/\bimport\s*\(\s*([^'"`\s)][^)]*|`[^`]*\$\{[^`]*`)\)/g))
    unanalysable.push(m[1]);
  return { found, unanalysable };
}

/**
 * `frapto app-server` must not load the terminal UI. Starting from every non-test module of src/appserver, follow the
 * relative imports (static, side-effect, dynamic, re-export; any file, in or out of appserver/) and refuse ink, react,
 * and any module of src/tui except the two plain-text helpers. bin.ts has one static import (the stdout guard, which
 * must run before any other module is evaluated). Source-level; the bundle test measures the same thing by running
 * it. Skipped for an app directory without sources.
 */
export function checkAppServerPath(appDir) {
  const problems = [];
  const src = join(appDir, 'src');
  const dir = join(src, 'appserver');
  if (!existsSync(dir)) return problems;
  const allowedTui = new Set([join(src, 'tui', 'editor.ts'), join(src, 'tui', 'width.ts')]);
  const rel = (f) => f.slice(appDir.length + 1);
  const resolveRel = (from, spec) => {
    const base = resolve(dirname(from), spec);
    for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, join(base, 'index.ts')]) {
      if (existsSync(c) && statSync(c).isFile()) return c;
    }
    return undefined;
  };
  const queue = readdirSync(dir)
    .filter((n) => /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) && n !== 'lifekit.ts')
    .map((n) => join(dir, n));
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const { found, unanalysable } = specifiersOf(readText(file) ?? '');
    for (const u of unanalysable) {
      problems.push(
        `${rel(file)}: an import() the check cannot follow (${u.slice(0, 40)}); the app-server path must be analysable`,
      );
    }
    for (const spec of found) {
      if (/^(?:ink|react)(?:[-/]|$)/.test(spec) || /^ink-/.test(spec)) {
        problems.push(`${rel(file)}: the app-server path must not reference ${spec}`);
      } else if (spec.startsWith('.')) {
        const target = resolveRel(file, spec);
        if (target === undefined) {
          problems.push(`${rel(file)}: cannot resolve ${spec}`);
        } else if (target.startsWith(join(src, 'tui') + sep) && !allowedTui.has(target)) {
          problems.push(
            `${rel(file)}: the app-server path must not reach ${rel(target)} (the terminal UI)`,
          );
        } else {
          queue.push(target);
        }
      }
    }
  }
  const bin = readText(join(src, 'bin.ts'));
  if (bin !== undefined) {
    const statics = [...bin.matchAll(/^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gms)].map(
      (m) => m[1],
    );
    const bare = [...bin.matchAll(/^import\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    const all = [...statics, ...bare];
    if (all.length !== 1 || all[0] !== './appserver/hygiene.ts') {
      problems.push(
        `src/bin.ts: its only static import must be ./appserver/hygiene.ts (found ${JSON.stringify(all)})`,
      );
    }
  }
  return problems;
}

export function checkBundle({
  appDir,
  env = process.env,
  maxSize = MAX_BUNDLE_SIZE,
  run = true,
  pack = true,
  forbidPaths = [],
  nodeBin = process.execPath,
  repoRoot = defaultRepoRoot,
  userNames = [userInfoName(), basename(homedir())],
}) {
  const problems = [];
  const bundlePath = join(appDir, 'dist', 'frapto.mjs');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  } catch (e) {
    return [`package.json: cannot read it (${e.message})`];
  }
  const text = readText(bundlePath);
  problems.push(...checkManifest(manifest));
  if (text === undefined) {
    problems.push('dist/frapto.mjs: cannot read it (build the bundle first: pnpm build:cli)');
    return problems;
  }
  problems.push(...checkDist(join(appDir, 'dist')));

  const st = statSync(bundlePath);
  if (process.platform !== 'win32' && (st.mode & 0o111) !== 0o111) {
    problems.push(
      'dist/frapto.mjs: not executable (the build must chmod it: npm links the bin to this file)',
    );
  }
  if (st.size > maxSize) {
    problems.push(`dist/frapto.mjs: size ${st.size} bytes exceeds the budget of ${maxSize}`);
  }
  problems.push(...checkContents(text, { appDir, env, forbidPaths, repoRoot, userNames }));
  problems.push(...checkAppServerPath(appDir));
  problems.push(...checkLicenses(text, readText(join(appDir, 'THIRD_PARTY_LICENSES.txt'))));
  if (run) problems.push(...runBundle(bundlePath, manifest.version, nodeBin));
  if (pack) problems.push(...checkPack(appDir));
  return problems;
}

function main(argv) {
  let appDir = join(defaultRepoRoot, 'apps', 'cli');
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') appDir = resolve(argv[++i] ?? '');
    else if (a === '--no-pack') opts.pack = false;
    else if (a === '--no-run') opts.run = false;
    else if (a === '--max-size') opts.maxSize = Number(argv[++i]);
    else {
      console.error(`check-cli-bundle: unknown argument ${JSON.stringify(a)}`);
      return 2;
    }
  }
  if (!existsSync(join(appDir, 'package.json'))) {
    console.error(`check-cli-bundle: cannot read ${join(appDir, 'package.json')}`);
    return 1;
  }
  const problems = checkBundle({ appDir, ...opts });
  for (const p of problems) console.error(`check-cli-bundle: ${p}`);
  if (problems.length === 0) console.log('check-cli-bundle: ok');
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
