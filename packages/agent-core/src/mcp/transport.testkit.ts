// SPDX-License-Identifier: Apache-2.0
//
// An in-memory McpTransport for tests (not exported by the package): the test plays the server by pushing lines
// and reads what the client wrote. Nothing here waits for time.

import type { McpTransport } from './client.js';

type Json = Record<string, unknown>;

export interface MemTransport {
  transport: McpTransport;
  /** Every line the client wrote, in order, as text. */
  written: string[];
  /** The same, parsed. */
  sent(): Json[];
  /** The requests and notifications of one method that the client wrote. */
  sentOf(method: string): Json[];
  last(): Json;
  /** The server says something (an object is serialised; a string is sent as it is). */
  push(msg: unknown): void;
  pushOversize(): void;
  pushClose(why: 'eof' | 'error' | 'unterminated_line'): void;
  closeCalls: number;
  /** What `write` returns next (default `true`). A promise that never settles models a server that does not read. */
  writeResult: () => boolean | Promise<void>;
  /** Called with every parsed line the client writes, before write returns (the test plays a quick server). */
  onWrite?: (msg: Json) => void;
}

export function memTransport(): MemTransport {
  let line: (l: string) => void = () => {};
  let over: () => void = () => {};
  let close: (why: 'eof' | 'error' | 'unterminated_line') => void = () => {};
  const m: MemTransport = {
    written: [],
    closeCalls: 0,
    writeResult: () => true,
    sent: () => m.written.map((w) => JSON.parse(w) as Json),
    sentOf: (method) => m.sent().filter((x) => x['method'] === method),
    last: () => JSON.parse(m.written[m.written.length - 1] ?? 'null') as Json,
    push: (msg) => line(typeof msg === 'string' ? msg : JSON.stringify(msg)),
    pushOversize: () => over(),
    pushClose: (why) => close(why),
    transport: {
      write(l: string) {
        m.written.push(l);
        const r = m.writeResult();
        m.onWrite?.(JSON.parse(l) as Json);
        return r;
      },
      onLine: (cb) => {
        line = cb;
      },
      onOversize: (cb) => {
        over = cb;
      },
      onClose: (cb) => {
        close = cb;
      },
      close: () => {
        m.closeCalls++;
        return Promise.resolve();
      },
    },
  };
  return m;
}

/** Lets promise callbacks and microtasks run (no timers involved). */
export async function settle(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/** Lets stream events (which run on process.nextTick / setImmediate) happen. No timer, no wall clock. */
export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
