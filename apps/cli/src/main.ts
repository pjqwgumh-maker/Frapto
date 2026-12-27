// SPDX-License-Identifier: Apache-2.0
import {
  JournalError,
  SessionError,
  createDisplay,
  createRedactor,
  killActiveShellGroups,
  type Redactor,
} from '@frapto/agent-core';
import { RelayUnavailableError, type RelayConnection } from '@frapto/relay-client';
import { version } from '../package.json';
import { MAX_PROMPT_BYTES, UsageError, parseArgs, usageKey, type CliArgs } from './args.ts';
import { compose } from './compose.ts';
import { ConfigError, configKey } from './config.ts';
import { EXIT, STOP_SIGNALS, killEveryChild, signalExitCode, type StopSignal } from './exit.ts';
import {
  createTranslator,
  detectLanguage,
  type Lang,
  type MessageKey,
  type Translator,
} from './messages/index.ts';
import { createDenyAllApprover, runPrint } from './modes/print.ts';
import type { AppServerIo } from './appserver/lifecycle.ts';

export interface SignalProc {
  on(event: StopSignal, fn: () => void): unknown;
  off(event: StopSignal, fn: () => void): unknown;
  /** Used for the second signal only: the first asks for a clean stop, the second does not wait for it. */
  exit?(code: number): void;
}

/** A terminal the interactive mode may draw on: only given when standard input AND output are terminals. */
export interface Terminal {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin?: AsyncIterable<Buffer | string> & { destroy?: () => unknown };
  stdinIsTTY?: boolean;
  /** Set (by bin.ts) only when both standard input and standard output are terminals; the TUI needs both. */
  terminal?: Terminal;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** The process, or a stand-in in tests: where the stop signals come from. */
  proc?: SignalProc;
  /** The redactor the crash handlers use (main adds what it learns to it). */
  redactor?: Redactor;
  /** Lets the crash handler close the runtime of a run that is still going. */
  setCleanup?: (fn: (() => void) | undefined) => void;
  /**
   * The streams of `frapto app-server`: given by bin.ts after the stdout guard (hygiene.ts), or by a test. Without
   * them the command is refused. `setRedact` lets the guard mask what the stderr lines may hold.
   */
  appServer?: Omit<AppServerIo, 'stderr' | 'proc'> & {
    setRedact?: (fn: (s: string) => string) => void;
  };
  /** Test seams (see compose). */
  home?: string;
  fetch?: typeof fetch;
  discover?: (o: { env: Record<string, string | undefined> }) => Promise<RelayConnection>;
}

const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, ' ').trim();

/**
 * The prompt on standard input: at most MAX_PROMPT_BYTES (reading stops, and the stream is dropped, at the cap),
 * valid UTF-8, no NUL, not blank. Stops when `aborted` settles.
 */
async function readStdinPrompt(
  stdin: NonNullable<Io['stdin']>,
  aborted: Promise<'aborted'>,
): Promise<string | 'aborted'> {
  const it = stdin[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([it.next(), aborted]);
      if (next === 'aborted') return 'aborted';
      if (next.done === true) break;
      const buf = typeof next.value === 'string' ? Buffer.from(next.value, 'utf8') : next.value;
      total += buf.length;
      if (total > MAX_PROMPT_BYTES)
        throw new UsageError('prompt_too_large', { limit: MAX_PROMPT_BYTES });
      chunks.push(buf);
    }
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError('stdin_read');
  } finally {
    // not awaited: on a stream with a read still pending, return() settles only when that read does
    void Promise.resolve(it.return?.()).catch(() => undefined);
    stdin.destroy?.();
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new UsageError('bad_stdin');
  }
  if (text.includes('\0')) throw new UsageError('bad_stdin');
  if (text.trim() === '') throw new UsageError('empty_prompt');
  return text;
}

/**
 * The program, minus the process: arguments in, an exit code out, every byte through `io`. Import-safe: bin.ts is
 * the only file with a side effect. It never throws.
 */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const env = io.env ?? {};
  let lang: Lang = detectLanguage(env);
  let t: Translator = createTranslator(lang);
  // what is learnt about secrets goes into one redactor; the token of the environment is known from the start
  const redact: Redactor = io.redactor ?? createRedactor([]);
  // trimmed, as discovery trims it: a token with a trailing newline must still be masked
  const envToken = env['FRAPTO_RELAY_TOKEN']?.trim();
  if (typeof envToken === 'string' && envToken.length >= 4) redact.add(envToken);
  const display = createDisplay(redact);
  const say = (line: string): void => io.stderr(`${display.render(line)}\n`);
  let debug = env['FRAPTO_DEBUG'] === '1';
  let received: StopSignal | undefined;

  const failure = (e: unknown): number => {
    // a stop signal that arrived while something else was failing is still what the person asked for
    if (received !== undefined) return signalExitCode(received);
    const stack = e instanceof Error ? e.stack : undefined;
    let code: number = EXIT.error;
    let text: string;
    if (e instanceof UsageError) {
      code = EXIT.usage;
      text = `${t(usageKey(e.code, e.params), e.params)}\n${t('usage.hint')}`;
    } else if (e instanceof ConfigError) {
      code = EXIT.usage;
      text = t(configKey(e.code, e.params), e.params);
    } else if (e instanceof RelayUnavailableError) {
      code = EXIT.relayUnavailable;
      text = t(`relay.${e.reason}` as MessageKey, { message: e.message });
    } else if (e instanceof SessionError) {
      // naming a session that is not there (or is not an id) is a mistake in the command, not a failure
      if (e.code === 'not_found' || e.code === 'invalid_id') code = EXIT.usage;
      text = t('error.session', { message: e.message });
    } else if (e instanceof JournalError) {
      text = t('error.checkpoint', { message: e.message });
    } else {
      text = t('error.unexpected', {
        message: e instanceof Error ? e.message : 'unexpected failure',
      });
    }
    const [first = '', ...rest] = text.split('\n');
    say(`frapto: error: ${oneLine(first)}`);
    for (const l of rest) say(l);
    if (debug && stack !== undefined) say(stack);
    return code;
  };

  let args: CliArgs;
  try {
    args = parseArgs(argv, { stdinIsTTY: io.stdinIsTTY ?? false });
  } catch (e) {
    return failure(e);
  }
  if (args.debug) debug = true;

  if (args.mode === 'version') {
    io.stdout(`${version}\n`);
    return EXIT.ok;
  }
  if (args.mode === 'help') {
    io.stdout(`${t('help.text', { version })}\n`);
    return EXIT.ok;
  }
  if (args.mode === 'tui') {
    if (io.terminal === undefined) {
      say(`frapto: ${t('usage.tui_needs_terminal')}`);
      return EXIT.usage;
    }
    return runInteractive(args, io, {
      env,
      redact,
      version,
      failure,
      setLang: (l) => {
        lang = l;
        t = createTranslator(l);
      },
    });
  }

  if (args.mode === 'app-server') {
    const streams = io.appServer;
    if (streams === undefined || io.proc === undefined) {
      say(`frapto: ${t('usage.app_server_needs_streams')}`);
      return EXIT.usage;
    }
    try {
      const { runAppServerMode } = await import('./appserver/run.ts');
      const { setRedact, ...rest } = streams;
      setRedact?.((s) => display.render(s));
      const proc = io.proc;
      return await runAppServerMode({
        args,
        env,
        version,
        redact,
        ...(io.home !== undefined ? { home: io.home } : {}),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.discover !== undefined ? { discover: io.discover } : {}),
        io: {
          ...rest,
          stderr: io.stderr,
          proc: {
            on: (e, f) => proc.on(e, f),
            removeListener: (e, f) => proc.off(e, f),
            exit: (c) => proc.exit?.(c),
          },
        },
      });
    } catch (e) {
      return failure(e);
    }
  }

  // ---- print mode: stop signals first, so that nothing below can leave a child or a request behind
  const ac = new AbortController();
  let signals = 0;
  const handlers = new Map<StopSignal, () => void>();
  const aborted = new Promise<'aborted'>((resolve) =>
    ac.signal.addEventListener('abort', () => resolve('aborted'), { once: true }),
  );
  if (io.proc !== undefined) {
    const proc = io.proc;
    for (const sig of STOP_SIGNALS) {
      const fn = (): void => {
        signals++;
        if (signals === 1) {
          received = sig;
          ac.abort();
          killActiveShellGroups();
        } else {
          // the person is insisting: do not wait for the clean stop; whatever the process started goes now, before the
          // process is even asked to leave (its own `exit` hook would end the MCP servers too, but not a stand-in)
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
  const stopCode = (): number => signalExitCode(received ?? 'SIGINT');

  let rt: Awaited<ReturnType<typeof compose>> | undefined;
  try {
    let prompt = args.prompt;
    if (prompt === undefined) {
      if (io.stdin === undefined) throw new UsageError('prompt_needs_input');
      const read = await readStdinPrompt(io.stdin, aborted);
      if (read === 'aborted') return stopCode();
      prompt = read;
    }
    const composing = compose({
      args,
      env,
      cwd: io.cwd ?? process.cwd(),
      version,
      approver: createDenyAllApprover(),
      redactor: redact,
      onConfig: (c) => {
        lang = detectLanguage(env, c.language);
        t = createTranslator(lang);
      },
      ...(io.home !== undefined ? { home: io.home } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(io.discover !== undefined ? { discover: io.discover } : {}),
    });
    const first = await Promise.race([composing, aborted]);
    if (first === 'aborted') {
      // compose goes on in the background (a lookup cannot be cancelled): whatever it opens is closed when it ends
      composing.then(
        (late) => late.dispose(),
        () => undefined,
      );
      return stopCode();
    }
    rt = first;
    const runtime = rt;
    io.setCleanup?.(() => runtime.dispose());
    const code = await runPrint(
      rt,
      prompt,
      {
        stdout: { write: (s) => io.stdout(s) },
        stderr: { write: (s) => io.stderr(s) },
        format: args.outputFormat,
        verbose: args.verbose,
        t,
      },
      ac.signal,
    );
    return code === EXIT.interrupted && received !== undefined ? stopCode() : code;
  } catch (e) {
    return failure(e);
  } finally {
    io.setCleanup?.(undefined);
    try {
      rt?.dispose();
    } finally {
      // the exit code is not reported while an MCP server still runs: `dispose` began the stop (input closed, SIGTERM,
      // SIGKILL: bounded), and this is the wait for it. It never rejects. A second signal ends the wait (the process
      // leaves at once and takes the servers with it). It runs even when `dispose` threw.
      try {
        await rt?.mcp?.stop().catch(() => undefined);
      } finally {
        for (const [sig, fn] of handlers) io.proc?.off(sig, fn);
      }
    }
  }
}

/** The interactive mode. Ink and React are loaded here, on demand: `frapto -p` and `--version` never load them. */
async function runInteractive(
  args: CliArgs,
  io: Io,
  c: {
    env: Record<string, string | undefined>;
    redact: Redactor;
    version: string;
    failure: (e: unknown) => number;
    setLang: (lang: Lang) => void;
  },
): Promise<number> {
  const terminal = io.terminal;
  if (terminal === undefined) return EXIT.usage;
  try {
    const { runTui } = await import('./tui/run.tsx');
    return await runTui({
      args,
      env: c.env,
      cwd: io.cwd ?? process.cwd(),
      version: c.version,
      redact: c.redact,
      terminal,
      proc: io.proc,
      setCleanup: io.setCleanup,
      home: io.home,
      fetch: io.fetch,
      discover: io.discover,
      onLanguage: c.setLang,
    });
  } catch (e) {
    return c.failure(e);
  }
}
