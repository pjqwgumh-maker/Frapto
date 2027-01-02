// SPDX-License-Identifier: Apache-2.0
// Builds the relay as Frapto Desktop's Tauri sidecar:
// apps/desktop/src-tauri/binaries/frapto-relay-<host triple>[.exe]
// (`bundle.externalBin` in src-tauri/tauri.conf.json names it `binaries/frapto-relay`).
// Same policy as Relay Desktop's scripts/prepare-sidecar.mjs (native build, the sidecar is for the
// machine that runs this script); the triple and file-name rules are imported, not copied.
//   node apps/desktop/scripts/prepare-sidecar.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostTriple, sidecarFileName } from '../../../scripts/prepare-sidecar.mjs';

export { hostTriple, sidecarFileName };

export function sidecarOutDir(root) {
  return join(root, 'apps', 'desktop', 'src-tauri', 'binaries');
}

export function sidecarOutPath(root, triple) {
  return join(sidecarOutDir(root), sidecarFileName(triple));
}

// The CLI bundle (the app-server, Phase 4b D2, D5): apps/cli/dist/frapto.mjs, built by `pnpm --filter frapto
// build`, is copied to apps/desktop/src-tauri/resources/frapto.mjs, which `bundle.resources` in
// tauri.conf.json names. Kept apart from the relay build above: a different tool produces it and a
// different place holds it.
export function cliBundlePath(root) {
  return join(root, 'apps', 'cli', 'dist', 'frapto.mjs');
}

export function cliResourceDir(root) {
  return join(root, 'apps', 'desktop', 'src-tauri', 'resources');
}

export function cliResourcePath(root) {
  return join(cliResourceDir(root), 'frapto.mjs');
}

export function copyCliBundle(root) {
  const from = cliBundlePath(root);
  if (!existsSync(from)) {
    throw new Error(
      `the CLI is not built: ${from} is missing (run \`pnpm --filter frapto build\`)`,
    );
  }
  if (statSync(from).size === 0) {
    throw new Error(`the CLI bundle is empty: ${from} (run \`pnpm --filter frapto build\`)`);
  }
  const to = cliResourcePath(root);
  mkdirSync(cliResourceDir(root), { recursive: true });
  // copied beside the target and renamed into place, so a reader never sees half a file
  const tmp = `${to}.tmp`;
  copyFileSync(from, tmp);
  renameSync(tmp, to);
  return to;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const triple = hostTriple(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }));
  const out = sidecarOutPath(root, triple);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync('go', ['build', '-trimpath', '-o', out, './cmd/frapto-relay'], {
    cwd: join(root, 'relay'),
    stdio: 'inherit',
  });
  console.log(`built ${out}`);
  console.log(`bundled ${copyCliBundle(root)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
