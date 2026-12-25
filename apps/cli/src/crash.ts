// SPDX-License-Identifier: Apache-2.0
//
// What happens when something nobody expected goes wrong: an uncaught exception or a rejected promise that no one
// handles. The default (Node prints the stack, which can carry paths and the text of the error, which can carry
// whatever the failing call was holding) is not acceptable for a program that holds a relay token. Here:
//  - one line, redacted and terminal-safe; the stack only with --debug / FRAPTO_DEBUG=1, and then redacted too
//  - the session log is closed and child process groups are killed (`cleanup`), once
//  - exit 1
//  - a reader that went away (EPIPE on stdout, `frapto -p ... | head`) is not an error
import { createDisplay, type Redactor } from '@frapto/agent-core';

export interface CrashProc {
  on(event: string, fn: (e: unknown) => void): unknown;
  off(event: string, fn: (e: unknown) => void): unknown;
  exit(code: number): void;
}
export interface CrashStdout {
  on(event: 'error', fn: (e: Error) => void): unknown;
  off(event: 'error', fn: (e: Error) => void): unknown;
}

export function installCrashHandlers(o: {
  proc: CrashProc;
  stdout: CrashStdout;
  stderr: (text: string) => void;
  redact: Redactor;
  debug: boolean;
  /** Close what must be closed (session log, journal, child process groups). Must not need the event loop. */
  cleanup: () => void;
}): () => void {
  const display = createDisplay(o.redact);
  let handling = false;

  const describe = (e: unknown): { line: string; stack: string | undefined } => {
    let message = 'unexpected failure';
    let stack: string | undefined;
    try {
      if (e instanceof Error) {
        message = e.message;
        stack = e.stack;
      } else {
        message = String(e);
      }
    } catch {
      /* an object that cannot even be turned into text */
    }
    const line = display
      .render(message)
      .replace(/\s*[\r\n]+\s*/g, ' ')
      .trim()
      .slice(0, 500);
    return { line: line === '' ? 'unexpected failure' : line, stack };
  };

  const fatal = (e: unknown): void => {
    if (handling) {
      o.proc.exit(1);
      return;
    }
    handling = true;
    try {
      const { line, stack } = describe(e);
      let text = `frapto: error: ${line}\n`;
      if (o.debug && stack !== undefined) text += `${display.render(stack)}\n`;
      o.stderr(text);
    } catch {
      /* nothing left to say it with */
    }
    try {
      o.cleanup();
    } catch {
      /* cleanup is best effort here: the process is going down */
    }
    o.proc.exit(1);
  };

  const onStdoutError = (e: Error): void => {
    if ((e as NodeJS.ErrnoException).code === 'EPIPE') return;
    fatal(e);
  };
  const onException = (e: unknown): void => fatal(e);
  const onRejection = (e: unknown): void => fatal(e);

  o.proc.on('uncaughtException', onException);
  o.proc.on('unhandledRejection', onRejection);
  o.stdout.on('error', onStdoutError);
  return () => {
    o.proc.off('uncaughtException', onException);
    o.proc.off('unhandledRejection', onRejection);
    o.stdout.off('error', onStdoutError);
  };
}
