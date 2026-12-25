// SPDX-License-Identifier: Apache-2.0
// Usage: node scripts/check-pins.mjs [<package.json | glob>...]
// With no arguments: the root package.json plus every workspace listed in
// ./pnpm-workspace.yaml (so a new workspace directory is covered automatically
// and no glob needs quoting in the npm script, on any shell).
// Exits 1 unless every version a manifest can make pnpm resolve is exact
// (or `workspace:*`) and no install-time lifecycle script is declared. The rules
// live in check-pins-lib.mjs.
import { checkPatterns, defaultPatterns } from './check-pins-lib.mjs';

function main(args) {
  const cwd = process.cwd();
  let patterns = args;
  const derived = patterns.length === 0;
  if (derived) {
    try {
      patterns = defaultPatterns(cwd);
    } catch (err) {
      console.error(`check-pins: ${err.message}`);
      return 1;
    }
  }
  const ok = checkPatterns(patterns, cwd, (line) => console.error(line), {
    allowEmptyGlobs: derived,
  });
  return ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
