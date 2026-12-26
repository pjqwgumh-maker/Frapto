// SPDX-License-Identifier: Apache-2.0
// Stands in for the `terminal-size` package (4.0.1), which Ink uses as a last resort when stdout reports no size.
// The package asks the terminal by running `tput` and `resize` (execFileSync) with the whole environment of the
// process, and the environment of the CLI holds the relay token. Nothing here starts a process or reads the
// environment: the size is what stdout says, or 0 (Ink then falls back to 80 columns x 24 rows).
// vite.config.ts aliases `terminal-size` to this file; scripts/check-cli-bundle.mjs fails the build when any other
// module of the bundle can start a process.

export interface TerminalSize {
  columns: number;
  rows: number;
}

export default function terminalSize(): TerminalSize {
  return { columns: process.stdout.columns || 0, rows: process.stdout.rows || 0 };
}
