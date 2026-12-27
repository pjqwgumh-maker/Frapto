// SPDX-License-Identifier: Apache-2.0
//
// Starts the interactive mode: composes the runtime, draws the App on the person's terminal and gives the terminal
// back on EVERY way out (quit, signal, a crash that the bin's handlers catch, a failure of the screen itself).
//
// This file (and Ink and React with it) is loaded with `import()` from main.ts, so `frapto -p` never pays for them.
import { killActiveShellGroups, type ApprovalMode, type Redactor } from '@frapto/agent-core';
import { render } from 'ink';
import type { Readable, Writable } from 'node:stream';
import type { CliArgs } from '../args.ts';
import { compose, type ComposeOptions, type Runtime } from '../compose.ts';
import { EXIT, STOP_SIGNALS, killEveryChild, signalExitCode, type StopSignal } from '../exit.ts';
import { createTranslator, detectLanguage } from '../messages/index.ts';
import type { SignalProc } from '../main.ts';
import { App } from './App.tsx';
import { createGuardedStdin, type GuardedStdin } from './guarded-stdin.ts';
import { createApproverBridge, createHost } from './host-runtime.ts';
import { createTrustOffers } from './trust-offers.ts';
import { detectTheme } from './theme.ts';

export interface TuiTerminal {
  stdin: Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };
  stdout: Writable & {
    isTTY?: boolean;
    columns?: number;
    getColorDepth?: (env?: object) => number;
  };
}

export interface TuiRun {
  args: CliArgs;
  env: Record<string, string | undefined>;
  cwd: string;
  version: string;
  redact: Redactor;
  terminal: TuiTerminal;
  proc?: SignalProc | undefined;
  setCleanup?: ((fn: (() => void) | undefined) => void) | undefined;
  /** Test seams (see compose). */
  home?: string | undefined;
  fetch?: typeof fetch | undefined;
  discover?: ComposeOptions['discover'] | undefined;
  /** Test seams of the App. */
  approvalGuardMs?: number;
  batchMs?: number;
  /** What is told when the language of cli.toml is read (so that an error before the screen is in that language). */
  onLanguage?: (lang: 'en' | 'ja') => void;
}

/** Cursor back, bracketed paste off, synchronized output off, attributes reset. Harmless when already so. */
export const RESTORE = '\x1b[?25h\x1b[?2004l\x1b[?2026l\x1b[0m';

/** Resolves with the exit code. Throws what compose throws (main turns it into a message and a code). */
export async function runTui(o: TuiRun): Promise<number> {
  const { terminal } = o;
  let received: StopSignal | undefined;
  let signals = 0;
  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });

  // ---- stop signals first: from here on nothing can leave a child process or the terminal in a bad state
  const handlers = new Map<StopSignal, () => void>();
  if (o.proc !== undefined) {
    const proc = o.proc;
    for (const sig of STOP_SIGNALS) {
      const fn = (): void => {
        signals++;
        if (signals === 1) {
          received = sig;
          killActiveShellGroups();
          finish(signalExitCode(sig));
        } else {
          // insisting: everything the process started goes now (the MCP servers too), then the process is asked to leave
          try {
            killEveryChild();
          } finally {
            proc.exit?.(signalExitCode(received ?? sig));
          }
        }
      };
      handlers.set(sig, fn);
      proc.on(sig, fn);
    }
  }

  const bridge = createApproverBridge();
  // what the project asks to be trusted with is kept for /trust; nothing is trusted without the person saying so
  const offers = createTrustOffers();
  const base: Omit<ComposeOptions, 'args' | 'approver'> = {
    env: o.env,
    cwd: o.cwd,
    version: o.version,
    redactor: o.redact,
    trust: offers.callbacks,
    ...(o.home !== undefined ? { home: o.home } : {}),
    ...(o.fetch !== undefined ? { fetch: o.fetch } : {}),
    ...(o.discover !== undefined ? { discover: o.discover } : {}),
  };
  let rt: Runtime | undefined;
  let instance: ReturnType<typeof render> | undefined;
  let guarded: GuardedStdin | undefined;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    try {
      instance?.unmount();
    } catch {
      /* the terminal is restored below whatever Ink managed */
    }
    guarded?.dispose();
    try {
      terminal.stdout.write(RESTORE);
    } catch {
      /* a closed terminal has nothing to restore */
    }
    try {
      terminal.stdin.setRawMode?.(false);
    } catch {
      /* same */
    }
    try {
      terminal.stdin.pause();
    } catch {
      /* same */
    }
  };

  try {
    const composing = compose({
      ...base,
      args: o.args,
      approver: bridge.approver,
      onConfig: (c) => o.onLanguage?.(detectLanguage(o.env, c.language)),
    });
    const first = await Promise.race([composing, done.then(() => 'stopped' as const)]);
    if (first === 'stopped') {
      composing.then(
        (late) => late.dispose(),
        () => undefined,
      );
      return signalExitCode(received ?? 'SIGINT');
    }
    rt = first;
    const lang = detectLanguage(o.env, rt.config.language);
    const t = createTranslator(lang);
    const theme = detectTheme(o.env, terminal.stdout);
    const host = createHost({
      rt,
      version: o.version,
      cwd: rt.workspace.root,
      t,
      bridge,
      offers,
      recompose: ({ resume, approval, route, mcpAfter }) => {
        offers.clear();
        const rest = { ...o.args };
        delete rest.resume;
        return compose({
          ...base,
          approver: bridge.approver,
          ...(mcpAfter !== undefined ? { mcpAfter } : {}),
          args: {
            ...rest,
            approval: approval as ApprovalMode,
            route,
            ...(resume !== undefined ? { resume } : {}),
          },
        });
      },
      ...(o.args.resume !== undefined ? { resumed: { messages: rt.state.history.length } } : {}),
    });

    o.setCleanup?.(() => {
      restore();
      host.dispose();
    });

    // a closed terminal or a broken pipe ends the session; there is nobody to show anything to
    const gone = (): void => finish(signalExitCode('SIGHUP'));
    terminal.stdin.once('end', gone);
    terminal.stdin.once('close', gone);
    terminal.stdout.on('error', gone);

    // Ink reads the terminal through the paste guard: what a paste says is never a key
    guarded = createGuardedStdin(terminal.stdin);
    instance = render(
      <App
        host={host}
        theme={theme}
        onExit={(code) => finish(code)}
        {...(o.approvalGuardMs !== undefined ? { approvalGuardMs: o.approvalGuardMs } : {})}
        {...(o.batchMs !== undefined ? { batchMs: o.batchMs } : {})}
      />,
      {
        stdout: terminal.stdout as NodeJS.WriteStream,
        stdin: guarded as unknown as NodeJS.ReadStream,
        // Ctrl-C is a key of the program (stop the turn / deny / quit), not a signal Ink should act on
        exitOnCtrlC: false,
        patchConsole: false,
        interactive: true,
      },
    );
    // a failure of the screen itself (a render error) ends the session with an error, not a hang
    instance.waitUntilExit().then(
      () => finish(EXIT.ok),
      () => finish(EXIT.error),
    );

    const code = await done;
    terminal.stdin.off('end', gone);
    terminal.stdin.off('close', gone);
    terminal.stdout.off('error', gone);
    restore();
    host.dispose();
    return code;
  } finally {
    restore();
    o.setCleanup?.(undefined);
    rt?.dispose();
    // the exit code is not reported while an MCP server still runs (bounded; never rejects; a second signal ends the wait)
    await rt?.mcp?.stop().catch(() => undefined);
    for (const [sig, fn] of handlers) o.proc?.off(sig, fn);
  }
}
