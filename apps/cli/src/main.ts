// SPDX-License-Identifier: Apache-2.0
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json';

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// Placeholder entry point: only --version exists until the CLI is wired up.
// Unknown arguments are never echoed (a future flag could carry a secret).
export function main(argv: readonly string[], io: Io): number {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    io.stdout(`${pkg.version}\n`);
    return 0;
  }
  io.stderr('frapto: unsupported arguments (only --version is available yet)\n');
  return 2;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = main(process.argv.slice(2), {
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
  });
}
