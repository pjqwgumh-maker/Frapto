// SPDX-License-Identifier: Apache-2.0
// The one thing a host has to provide to talk to `frapto app-server`: a pair of byte streams. The client frames,
// checks and limits everything above this line, so a transport only moves bytes. A Node child process
// (`@frapto/app-server-client/node`), an in-memory pipe (`./memory`, for tests and same-process use) and Frapto
// Desktop's Tauri sidecar (a Rust implementation of this interface; UNVERIFIED, nothing here runs it) are all the same
// thing to the client. No `node:` module is named in this file: it runs in a browser.

export interface TransportCloseInfo {
  /**
   * `eof`: the other end closed the stream (or this end did, for an in-memory pipe). `exit`: the server process ended
   * (`code` is its exit code; there is none when a signal ended it). `error`: the stream broke or the process could not
   * be started. The transport never says more than this: no text of the failure.
   */
  reason: 'eof' | 'exit' | 'error';
  code?: number;
}

/**
 * Contract (each point is tested for the memory transport and the Node one):
 *  - `write` hands over a chunk (the transport may keep it, so the caller does not reuse it) and returns `false` when its
 *    buffer is full: the caller stops writing until the callback of `onDrain` runs. `write` never throws.
 *  - `onData`, `onClose` and `onDrain` register the callback; the client registers each once. Data that arrives before
 *    `onData` is registered is kept for it. `onClose` runs exactly once, after the last byte was delivered, even when the
 *    stream was already closed at registration. `onDrain`'s callback runs once, the next time the buffer is empty.
 *  - `close` ends this side (the server sees end of input and shuts down). It is idempotent and never throws.
 */
export interface Transport {
  write(chunk: Uint8Array): boolean;
  onData(cb: (chunk: Uint8Array) => void): void;
  onClose(cb: (info: TransportCloseInfo) => void): void;
  onDrain(cb: () => void): void;
  close(): void;
}
