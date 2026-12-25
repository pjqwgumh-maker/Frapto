// SPDX-License-Identifier: Apache-2.0
import { createRedactor, killActiveShellGroups } from '@frapto/agent-core';
import { installCrashHandlers } from './crash.ts';
import { main } from './main.ts';

// The bundle entry. It always runs: there is deliberately no "am I the entry point?" guess, which could make the CLI
// exit 0 having done nothing (symlinked bin, a compiled binary, or being imported).
//
// process.exitCode (not exit()) so that stdout flushes; an unref'd timer ends a process that something (an open
// socket) keeps alive after main is done, without keeping a finished one waiting.
const env = process.env;
const redactor = createRedactor(
  [env['FRAPTO_RELAY_TOKEN']?.trim()].filter(
    (v): v is string => typeof v === 'string' && v.length >= 4,
  ),
);
let cleanup: (() => void) | undefined;

installCrashHandlers({
  proc: process as never,
  stdout: process.stdout,
  stderr: (s) => void process.stderr.write(s),
  redact: redactor,
  debug: env['FRAPTO_DEBUG'] === '1' || process.argv.includes('--debug'),
  cleanup: () => {
    try {
      cleanup?.();
    } finally {
      killActiveShellGroups();
    }
  },
});

const code = await main(process.argv.slice(2), {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
  stdin: process.stdin,
  stdinIsTTY: process.stdin.isTTY === true,
  // the interactive mode needs both ends to be a terminal; without them main refuses it (exit 2)
  ...(process.stdin.isTTY === true && process.stdout.isTTY === true
    ? { terminal: { stdin: process.stdin, stdout: process.stdout } }
    : {}),
  env,
  cwd: process.cwd(),
  proc: process as never,
  redactor,
  setCleanup: (fn) => {
    cleanup = fn;
  },
});
process.exitCode = code;
setTimeout(() => process.exit(code), 5_000).unref();
