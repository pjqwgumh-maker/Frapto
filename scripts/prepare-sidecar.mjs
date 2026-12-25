// SPDX-License-Identifier: Apache-2.0
// Builds the relay as the Tauri sidecar: src-tauri/binaries/frapto-relay-<host triple>[.exe]
// (`bundle.externalBin` in tauri.conf.json names it `binaries/frapto-relay`).
// Native build only: the sidecar is for the machine that runs this script.
//   node scripts/prepare-sidecar.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function hostTriple(rustcVV) {
  const m = /^host:\s*(\S+)\s*$/m.exec(rustcVV);
  if (!m) throw new Error('could not read the host triple from `rustc -vV`');
  return m[1];
}

export function sidecarFileName(triple) {
  if (!/^[A-Za-z0-9_.-]+$/.test(triple)) throw new Error('not a plain target triple');
  return `frapto-relay-${triple}${triple.includes('windows') ? '.exe' : ''}`;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const triple = hostTriple(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }));
  const out = join(root, 'apps/relay-desktop/src-tauri/binaries', sidecarFileName(triple));
  mkdirSync(dirname(out), { recursive: true });
  execFileSync('go', ['build', '-trimpath', '-o', out, './cmd/frapto-relay'], {
    cwd: join(root, 'relay'),
    stdio: 'inherit',
  });
  console.log(`built ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
