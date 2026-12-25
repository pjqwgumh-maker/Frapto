// SPDX-License-Identifier: Apache-2.0
import { main } from './main.ts';

// The bundle entry. It always runs: there is deliberately no "am I the entry
// point?" guess, which could make the CLI exit 0 having done nothing (symlinked
// bin, a compiled binary, or being imported). process.exitCode (not exit()) so
// stdout flushes.
process.exitCode = main(process.argv.slice(2), {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
});
