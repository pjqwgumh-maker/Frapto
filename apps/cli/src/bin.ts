// SPDX-License-Identifier: Apache-2.0
//
// The bundle entry. It always runs: there is deliberately no "am I the entry point?" guess, which could make the CLI
// exit 0 having done nothing (symlinked bin, a compiled binary, or being imported).
//
// ORDER MATTERS for `frapto app-server`, whose standard output is the protocol: the stdout guard (hygiene.ts, no
// dependencies) takes the real `write` BEFORE any other module of the program is evaluated, so no module can keep a
// reference to it, and everything that prints by accident goes to standard error. That is why this file has one static
// import and loads the rest with `await import()`; the other modes behave as they did.
//
// process.exitCode (not exit()) so that stdout flushes; an unref'd timer ends a process that something (an open
// socket) keeps alive after main is done, without keeping a finished one waiting.
import { guardStdout } from './appserver/hygiene.ts';

const appServer = process.argv[2] === 'app-server';
const guard = appServer ? guardStdout(process as never) : undefined;

const { createRedactor } = await import('@frapto/agent-core');
const { killEveryChild } = await import('./exit.ts');
const { installCrashHandlers } = await import('./crash.ts');
const { main } = await import('./main.ts');

const env = process.env;
const redactor = createRedactor(
  [env['FRAPTO_RELAY_TOKEN']?.trim()].filter(
    (v): v is string => typeof v === 'string' && v.length >= 4,
  ),
);
let cleanup: (() => void) | undefined;

installCrashHandlers({
  proc: process as never,
  // app-server: standard output belongs to the frame writer; its errors are handled there (an EPIPE ends the server)
  stdout: guard !== undefined ? { on: () => undefined, off: () => undefined } : process.stdout,
  stderr: (s) => void process.stderr.write(s),
  redact: redactor,
  debug: env['FRAPTO_DEBUG'] === '1' || process.argv.includes('--debug'),
  cleanup: () => {
    try {
      cleanup?.();
    } finally {
      // shell commands and MCP servers: SIGKILL of every group (what the `exit` hooks would do a moment later, said here
      // so that this path does not depend on them)
      killEveryChild();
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
  ...(guard !== undefined
    ? {
        appServer: {
          stdin: process.stdin,
          sink: guard.frameSink,
          onStdoutError: guard.onError,
          setRedact: guard.setRedact,
          // the client stopped reading: what is queued in standard output is lost anyway, and would keep the process
          abandon: (c: number) => {
            if (guard.pending()) process.exit(c);
          },
        },
      }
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
