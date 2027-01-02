// SPDX-License-Identifier: Apache-2.0
//
// The scripted app-server of the e2e shell: the fake server (src/coding/testkit/fakeServer.ts) behind the stand-in of
// `appserver_*` (support/shell.ts). The page writes a line; the fake answers as the real server does; the bytes it writes
// are cut into lines the way the Rust side cuts them (invalid UTF-8 and lines over the output limit are reported as
// `invalid`, not as text), and the end of the process is a `close` event.
//
// It is a child-LIKE object in the same process, not an operating-system child: the sources are TypeScript with
// extensionless imports and run only under the test runner's loader. The wire is the same bytes either way.
// No timer, no clock reading (test/no-fixed-sleeps): everything moves on microtasks.
import { MAX_LINE_BYTES_OUT } from '@frapto/app-server-protocol';
import {
  createFakeServer,
  type FakeServer,
  type FakeServerOptions,
} from '../../src/coding/testkit/fakeServer';
import type { ServerScript } from '../../src/coding/testkit/script';
import type { AppServerEvent, AppServerStandIn } from './shell';

export interface FakeChild {
  readonly fake: FakeServer;
  /** One line from the page (no newline). */
  write(line: string): void;
  /** Events as the Channel of `appserver_start` gets them, in order. */
  onEvent(cb: (ev: AppServerEvent) => void): void;
  /** The page stopped the process (or the test ended): end of input. */
  kill(): void;
}

const NEWLINE = 0x0a;

export function spawnFakeServerProcess(
  script: ServerScript = {},
  options: FakeServerOptions = {},
): FakeChild {
  const fake = createFakeServer(script, options);
  const listeners: ((ev: AppServerEvent) => void)[] = [];
  const emit = (ev: AppServerEvent): void => {
    for (const l of listeners) l(ev);
  };
  let pending: number[] = [];
  let tooLong = false;
  const utf8 = new TextDecoder('utf-8', { fatal: true });

  const flushLine = (): void => {
    const bytes = Uint8Array.from(pending);
    const over = tooLong;
    pending = [];
    tooLong = false;
    if (over) return emit({ kind: 'invalid', reason: 'too_large' });
    let text: string;
    try {
      text = utf8.decode(bytes);
    } catch {
      return emit({ kind: 'invalid', reason: 'utf8' });
    }
    emit({ kind: 'line', text });
  };

  fake.transport.onData((chunk) => {
    for (const b of chunk) {
      if (b === NEWLINE) flushLine();
      else if (pending.length >= MAX_LINE_BYTES_OUT) tooLong = true;
      else pending.push(b);
    }
  });
  fake.transport.onClose((info) => {
    if (pending.length > 0) flushLine();
    emit(
      info.reason === 'exit' && info.code !== undefined
        ? { kind: 'close', reason: 'exited', code: info.code }
        : { kind: 'close', reason: 'stopped' },
    );
  });

  const enc = new TextEncoder();
  return {
    fake,
    write(line) {
      fake.transport.write(new Uint8Array(enc.encode(`${line}\n`)));
    },
    onEvent(cb) {
      listeners.push(cb);
    },
    kill() {
      fake.transport.close();
    },
  };
}

/** Wires a fake to the stand-in: the page's lines go to the fake, the fake's bytes come back as Channel events. */
export function attachFakeServer(
  standIn: AppServerStandIn,
  script: ServerScript = {},
  options: FakeServerOptions = {},
): { child: FakeChild; dispose(): void } {
  const child = spawnFakeServerProcess(script, options);
  standIn.onLine = (line) => child.write(line);
  child.onEvent((ev) => {
    if (ev.kind === 'close') {
      // the process ended by itself: the stand-in says so to the page (and stops running)
      if (standIn.running) standIn.end('exited', ev.code);
      return;
    }
    standIn.emit(ev);
  });
  return {
    child,
    dispose() {
      standIn.onLine = undefined;
      child.kill();
    },
  };
}
