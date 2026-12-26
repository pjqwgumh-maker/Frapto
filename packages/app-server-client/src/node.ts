// SPDX-License-Identifier: Apache-2.0
// The Node-only entry: start `frapto app-server` as a child process and speak over its standard input and output.
//   - no shell (`shell: false`): the command is a file to run and the arguments are passed as they are;
//   - the environment is exactly what the caller names (nothing is inherited), so the relay token can be given to the
//     child through `env` and never through `args` (a command line is visible to every process of the machine);
//   - standard error is the server's diagnostics: an async iterable of text, bounded (a reader that is slow or absent
//     loses the oldest text, never stalls the child or grows without bound). It is the server's text: the client never
//     puts it in an error, and a host that shows it shows it as text.
// The Tauri sidecar of Frapto Desktop is the same `Transport` written in Rust (UNVERIFIED here).
import { spawn, type ChildProcess } from 'node:child_process';
import type { Transport, TransportCloseInfo } from './transport';

export interface SpawnAppServerOptions {
  command: string;
  args?: string[];
  /** The whole environment of the child (nothing else is inherited). */
  env: Record<string, string>;
  cwd?: string;
}

export interface AppServerProcess {
  transport: Transport;
  stderr: AsyncIterable<string>;
  /** Ends the child at once (default SIGTERM: the server shuts its sessions down; SIGKILL leaves its shell children). */
  kill(signal?: 'SIGTERM' | 'SIGKILL'): void;
}

/** The most stderr text kept for a reader that has not come yet, in characters. */
const MAX_STDERR_CHARS = 1_048_576;

export function spawnAppServer(o: SpawnAppServerOptions): AppServerProcess {
  let child: ChildProcess | undefined;
  let spawnFailed = false;
  try {
    child = spawn(o.command, o.args ?? [], {
      shell: false,
      env: { ...o.env },
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch {
    spawnFailed = true;
  }

  let onData: ((c: Uint8Array) => void) | undefined;
  let onClose: ((i: TransportCloseInfo) => void) | undefined;
  let drain: (() => void)[] = [];
  const early: Uint8Array[] = [];
  let closeInfo: TransportCloseInfo | undefined;
  let closeDelivered = false;
  let dead = spawnFailed;

  const deliverClose = (): void => {
    if (closeInfo === undefined || closeDelivered || onClose === undefined) return;
    closeDelivered = true;
    const cb = onClose;
    const info = closeInfo;
    try {
      cb(info);
    } catch {
      // a callback of the host that throws must not break the transport
    }
  };
  const finish = (info: TransportCloseInfo): void => {
    if (closeInfo !== undefined) return;
    closeInfo = info;
    dead = true;
    deliverClose();
  };

  // ---- stderr: a bounded queue behind an async iterator ----
  let errChunks: string[] = [];
  let errChars = 0;
  let errEnded = false;
  let errWaiter: ((r: IteratorResult<string>) => void) | undefined;
  const errPush = (s: string): void => {
    if (errWaiter !== undefined) {
      const w = errWaiter;
      errWaiter = undefined;
      w({ value: s, done: false });
      return;
    }
    errChunks.push(s);
    errChars += s.length;
    while (errChars > MAX_STDERR_CHARS && errChunks.length > 1)
      errChars -= (errChunks.shift() as string).length;
    if (errChars > MAX_STDERR_CHARS) {
      errChunks = [(errChunks[0] as string).slice(-MAX_STDERR_CHARS)];
      errChars = errChunks[0]!.length;
    }
  };
  const errEnd = (): void => {
    errEnded = true;
    if (errWaiter !== undefined) {
      const w = errWaiter;
      errWaiter = undefined;
      w({ value: undefined, done: true });
    }
  };
  const stderr: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (errChunks.length > 0) {
          const s = errChunks.shift() as string;
          errChars -= s.length;
          return Promise.resolve({ value: s, done: false });
        }
        if (errEnded) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          errWaiter = resolve;
        });
      },
    }),
  };

  if (
    child === undefined ||
    child.stdin === null ||
    child.stdout === null ||
    child.stderr === null
  ) {
    queueMicrotask(() => {
      finish({ reason: 'error' });
      errEnd();
    });
  } else {
    const c = child;
    const { stdin, stdout } = c as {
      stdin: NonNullable<ChildProcess['stdin']>;
      stdout: NonNullable<ChildProcess['stdout']>;
    };
    stdout.on('data', (buf: Buffer) => {
      const chunk = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (onData === undefined) early.push(chunk.slice());
      else
        try {
          onData(chunk);
        } catch {
          // as above
        }
    });
    const decoder = new TextDecoder('utf-8');
    c.stderr!.on('data', (buf: Buffer) => errPush(decoder.decode(buf, { stream: true })));
    c.stderr!.on('end', errEnd);
    stdin.on('drain', () => {
      const waiting = drain;
      drain = [];
      for (const cb of waiting) {
        try {
          cb();
        } catch {
          // as above
        }
      }
    });
    // the server going away shows as EPIPE on stdin; the 'close' of the child says why it went
    stdin.on('error', () => undefined);
    stdout.on('error', () => undefined);
    c.stderr!.on('error', () => undefined);
    c.on('error', () => {
      // the process could not be started (no such file, not allowed) or could not be signalled
      if (c.pid === undefined) {
        finish({ reason: 'error' });
        errEnd();
      }
    });
    c.on('close', (code) => {
      finish(typeof code === 'number' ? { reason: 'exit', code } : { reason: 'exit' });
      errEnd();
    });
  }

  const transport: Transport = {
    write(chunk) {
      if (dead || child?.stdin == null || child.stdin.destroyed || !child.stdin.writable)
        return true;
      try {
        return child.stdin.write(chunk);
      } catch {
        return true;
      }
    },
    onData(cb) {
      onData = cb;
      while (early.length > 0) {
        const c = early.shift() as Uint8Array;
        try {
          cb(c);
        } catch {
          // as above
        }
      }
    },
    onClose(cb) {
      onClose = cb;
      deliverClose();
    },
    onDrain(cb) {
      drain.push(cb);
    },
    close() {
      try {
        child?.stdin?.end();
      } catch {
        // already closed
      }
    },
  };

  return {
    transport,
    stderr,
    kill(signal = 'SIGTERM') {
      try {
        child?.kill(signal);
      } catch {
        // already gone
      }
    },
  };
}
