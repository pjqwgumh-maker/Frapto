// SPDX-License-Identifier: Apache-2.0
import { version } from '../package.json';

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

// Placeholder entry logic: only --version exists until the CLI is wired up.
// Unknown arguments are never echoed (a future flag could carry a secret).
// Import-safe: bin.ts is the only file with a side effect.
export function main(argv: readonly string[], io: Io): number {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    io.stdout(`${version}\n`);
    return 0;
  }
  io.stderr('frapto: unsupported arguments (only --version is available yet)\n');
  return 2;
}
