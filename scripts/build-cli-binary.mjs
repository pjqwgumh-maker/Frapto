// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/build-cli-binary.mjs [--app <apps/cli>] [--out <file>]
// OPTIONAL and EXPERIMENTAL. Compiles dist/frapto.mjs into a single-file executable for the machine it runs on with
// `bun build --compile`. bun is never a dependency of this repository: if it is not on PATH the script says so and
// exits 0, so the build and the end-to-end suite never need it. The main way to ship the CLI is the npm package
// (`bin` -> dist/frapto.mjs); see docs/cli.md for what was and was not verified about the binary.
//
//   - host only (no cross-compilation, which would download a runtime);
//   - `.env` and `bunfig.toml` autoloading is switched off: a repository the CLI is started in must not be able to
//     configure it (proxy variables, NODE_OPTIONS, ...) through files in its working directory;
//   - the licences travel next to it (<out>.licenses.txt), together with a statement of what else the binary holds.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The bun this was written and tried against. Another version is reported, not refused. */
const TESTED_BUN = '1.4.4';

const BUN_STATEMENT = `The executable frapto-bin also contains the Bun runtime (https://bun.sh). Bun is not covered by the
licences above: it is MIT-licensed and statically links further components, among them JavaScriptCore (LGPL-2.1),
whose notices are NOT reproduced here. This binary is experimental and must not be redistributed until Bun's own
licence notices (LICENSE.md in the Bun release it was built with) are added to what ships with it.
`;

function main(argv) {
  let appDir = join(repoRoot, 'apps', 'cli');
  let out;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') appDir = resolve(argv[++i] ?? '');
    else if (a === '--out') out = resolve(argv[++i] ?? '');
    else {
      console.error(`build-cli-binary: unknown argument ${JSON.stringify(a)}`);
      return 2;
    }
  }
  out ??= join(appDir, 'dist', 'frapto-bin');
  const bundle = join(appDir, 'dist', 'frapto.mjs');

  const probe = spawnSync('bun', ['--version'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: process.env,
  });
  if (probe.error || probe.status !== 0) {
    console.log(
      'build-cli-binary: skipped: bun not found on PATH (the single-file binary is optional; its build is UNVERIFIED on this machine)',
    );
    return 0;
  }
  const version = probe.stdout.trim();
  if (version !== TESTED_BUN) {
    console.log(
      `build-cli-binary: bun ${version} found; this script was tried with bun ${TESTED_BUN} only, so the result is UNVERIFIED`,
    );
  }
  if (!existsSync(bundle)) {
    console.error(
      `build-cli-binary: ${bundle} does not exist: build the bundle first (pnpm build:cli)`,
    );
    return 1;
  }
  const notices = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt'].map((f) => {
    try {
      return [f, readFileSync(join(appDir, f), 'utf8')];
    } catch {
      return [f, undefined];
    }
  });
  const lacking = notices.filter(([, text]) => text === undefined).map(([f]) => f);
  if (lacking.length > 0) {
    console.error(
      `build-cli-binary: missing ${lacking.join(', ')} in ${appDir} (run pnpm licenses:cli first)`,
    );
    return 1;
  }

  mkdirSync(dirname(out), { recursive: true });
  rmSync(out, { force: true });
  const r = spawnSync(
    'bun',
    [
      'build',
      '--compile',
      '--minify',
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      bundle,
      `--outfile=${out}`,
    ],
    { encoding: 'utf8', timeout: 600_000, env: process.env },
  );
  if (r.error || r.status !== 0) {
    rmSync(out, { force: true });
    console.error(`build-cli-binary: bun build failed (exit ${r.status ?? r.error?.code})`);
    if (r.stderr) console.error(r.stderr.trim());
    return 1;
  }
  const rule = '='.repeat(80);
  const side = [
    ...notices.map(([f, text]) => `${rule}\n${f}\n${rule}\n${text.trimEnd()}\n`),
    `${rule}\nBun\n${rule}\n${BUN_STATEMENT}`,
  ].join('\n');
  writeFileSync(`${out}.licenses.txt`, side);
  console.log(
    `build-cli-binary: wrote ${out} (EXPERIMENTAL; see docs/cli.md) and ${out}.licenses.txt`,
  );
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
