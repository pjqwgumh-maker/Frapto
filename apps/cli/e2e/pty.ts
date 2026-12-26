// SPDX-License-Identifier: Apache-2.0
//
// The CLI on a real pseudo terminal (pty-driver.py does the pty; Linux only), with the screen rebuilt by the terminal
// emulator of the TUI tests, so that a test can say what a person would see and whether the terminal was given back.
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { createTerminal, type Terminal } from '../src/tui/testing.tsx';
import { bundlePath, registerChild } from './helpers.ts';

export interface PtyExit {
  /** Exit code of the program, -1 when a signal killed it. */
  code: number;
  signal: number;
  /** Input modes of the terminal after the program ended: a program that died in raw mode leaves both at 0. */
  tty: { icanon: boolean; echo: boolean } | undefined;
}

export interface PtySession {
  /** The program's pid. */
  pid: number;
  /**
   * Resolves when the program has put the terminal in raw mode, i.e. when keystrokes reach it (Ink draws its first frame
   * before that, so the first frame is not a sign of it). Rejects after `ms` (default 15 s) with a message saying so.
   * A program that never goes raw (a plain `--version`) never resolves it: do not wait for it there.
   */
  ready(ms?: number): Promise<void>;
  term: Terminal;
  /** Everything the program wrote to the terminal. */
  raw(): string;
  screen(): string;
  write(keys: string): Promise<void>;
  until(pred: (screen: string) => boolean, what: string, ms?: number): Promise<void>;
  signal(sig: NodeJS.Signals): void;
  /** Closes the terminal's input: the program gets SIGHUP, as when a window closes. */
  hangup(): void;
  exit: Promise<PtyExit>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const DRIVER = fileURLToPath(new URL('./pty-driver.py', import.meta.url));

export function spawnPty(
  args: string[],
  o: {
    cwd: string;
    env: Record<string, string | undefined>;
    rows?: number;
    cols?: number;
    /** The program and its leading arguments; the default is node and the built bundle. */
    program?: string[];
  },
): Promise<PtySession> {
  const rows = o.rows ?? 40;
  const cols = o.cols ?? 100;
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', TERM: 'xterm-256color' };
  for (const [k, v] of Object.entries(o.env)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const driver: ChildProcess = spawn(
    'python3',
    [
      '-I',
      DRIVER,
      String(rows),
      String(cols),
      o.cwd,
      ...(o.program ?? [process.execPath, bundlePath()]),
      ...args,
    ],
    { env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  registerChild(driver, () => pid);
  const term = createTerminal(rows);
  const decoder = new StringDecoder('utf8');
  let raw = '';
  driver.stdout?.on('data', (b: Buffer) => {
    const s = decoder.write(b);
    raw += s;
    term.feed(s);
  });
  let driverErr = '';
  driver.stderr?.on('data', (b: Buffer) => (driverErr += b.toString()));
  driver.stdin?.on('error', () => undefined);

  let pid = 0;
  let tty: PtyExit['tty'];
  let resolveStart: (pid: number) => void = () => undefined;
  const started = new Promise<number>((r) => (resolveStart = r));
  let resolveRaw: () => void = () => undefined;
  const rawReady = new Promise<void>((r) => (resolveRaw = r));
  let resolveExit: (e: PtyExit) => void = () => undefined;
  const exit = new Promise<PtyExit>((r) => (resolveExit = r));
  let buf = '';
  (driver.stdio[3] as NodeJS.ReadableStream).on('data', (b: Buffer) => {
    buf += b.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const [kind, a, b2] = line.split(' ');
      if (kind === 'pid') {
        pid = Number(a);
        resolveStart(pid);
      } else if (kind === 'raw') {
        resolveRaw();
      } else if (kind === 'tty') {
        tty = { icanon: a === 'icanon=1', echo: b2 === 'echo=1' };
      } else if (kind === 'exit') {
        resolveExit({ code: Number(a), signal: Number(b2), tty });
      }
    }
  });
  driver.once('close', (code) => {
    if (code !== 0 && pid === 0) resolveStart(-1);
    // a driver that failed has no exit line: say so rather than hang
    setTimeout(() => resolveExit({ code: -2, signal: 0, tty }), 200).unref();
  });

  const session: PtySession = {
    get pid() {
      return pid;
    },
    ready(ms = 15_000) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `the program did not switch the terminal to raw mode within ${ms} ms (keystrokes would be lost). Screen:\n${session.screen()}\n${driverErr}`,
              ),
            ),
          ms,
        );
      });
      return Promise.race([rawReady, timeout]).finally(() => clearTimeout(timer));
    },
    term,
    raw: () => raw,
    screen: () => term.screen().join('\n'),
    async write(keys) {
      driver.stdin?.write(keys);
      await sleep(30);
    },
    async until(pred, what, ms = 15_000) {
      const end = Date.now() + ms;
      for (;;) {
        if (pred(session.screen())) return;
        if (Date.now() > end)
          throw new Error(
            `timed out waiting for ${what}. Screen:\n${session.screen()}\n${driverErr}`,
          );
        await sleep(20);
      }
    },
    signal(sig) {
      process.kill(pid, sig);
    },
    hangup() {
      driver.stdin?.end();
    },
    exit,
  };
  return started.then((p) => {
    if (p < 0) throw new Error(`pty driver failed: ${driverErr}`);
    return session;
  });
}
