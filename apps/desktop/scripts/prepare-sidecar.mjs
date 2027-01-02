// SPDX-License-Identifier: Apache-2.0
// Builds the relay as Frapto Desktop's Tauri sidecar:
// apps/desktop/src-tauri/binaries/frapto-relay-<host triple>[.exe]
// (`bundle.externalBin` in src-tauri/tauri.conf.json names it `binaries/frapto-relay`).
// Same policy as Relay Desktop's scripts/prepare-sidecar.mjs (native build, the sidecar is for the
// machine that runs this script); the triple and file-name rules are imported, not copied.
//   node apps/desktop/scripts/prepare-sidecar.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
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
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
