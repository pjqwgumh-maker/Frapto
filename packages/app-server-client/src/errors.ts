// SPDX-License-Identifier: Apache-2.0
// What the client throws. Every error is a CODE (a closed list), an optional schema PATH (a place the schema names,
// never anything the server sent), and, for an error answer of the server, its numeric code and the short `snake_case`
// name of its `data.code`. The `message` is a fixed sentence per code. There is no way to put bytes received from the
// server into an error, and the client has no logging at all: what a host shows or records is its decision, and it only
// ever holds these words.

export type ClientErrorCode =
  /** The connection ended (or was never open) before the answer came. `reason` says how. */
  | 'closed'
  | 'timeout'
  | 'aborted'
  /** The server answered with an error; see `rpcCode` and `detail`. */
  | 'rpc'
  /** The server's answer does not match the schema of the protocol; nothing of it is handed on. `path` says where. */
  | 'invalid_response'
  /** This side's own request does not fit the schema (or the text limit); nothing was written. */
  | 'invalid_argument'
  | 'version_mismatch'
  /** The turn's event buffer was passed (the host does not read fast enough); the server was asked to interrupt. */
  | 'client_overflow'
  /** A turn runs in this session already (checked locally, nothing was written). */
  | 'turn_in_progress'
  /** The session is closed (by `close()`, by the server, or with the connection). */
  | 'session_closed'
  /** The server broke the protocol in a way that cannot be followed (a seq that goes back); the session was ended. */
  | 'protocol_violation';

const MESSAGES: Readonly<Record<ClientErrorCode, string>> = Object.freeze({
  closed: 'The connection to the app-server is closed',
  timeout: 'The app-server did not answer in time',
  aborted: 'The request was aborted',
  rpc: 'The app-server answered with an error',
  invalid_response: 'The app-server sent an answer that does not match the protocol',
  invalid_argument: 'The request does not match the protocol',
  version_mismatch: 'The app-server does not speak this protocol version',
  client_overflow: 'The turn produced events faster than they were read',
  turn_in_progress: 'A turn is already running in this session',
  session_closed: 'The session is closed',
  protocol_violation: 'The app-server broke the protocol and the session was ended',
});

export interface ClientErrorDetails {
  /** A place in the schema (`/sessionId`, `/summary/paths/0`). */
  path?: string;
  /** The JSON-RPC code of the server's error (a number of the protocol's table). */
  rpcCode?: number;
  /** The server's `data.code`, when it is a well-formed short name. */
  detail?: string;
  /** For `closed`: why (`eof`, `exit`, `error`, `shutdown`, `too_many_protocol_errors`, ...). */
  reason?: string;
}

export class AppServerClientError extends Error {
  readonly code: ClientErrorCode;
  readonly path?: string;
  readonly rpcCode?: number;
  readonly detail?: string;
  readonly reason?: string;

  constructor(code: ClientErrorCode, d: ClientErrorDetails = {}) {
    super(MESSAGES[code]);
    this.name = 'AppServerClientError';
    this.code = code;
    if (d.path !== undefined) this.path = d.path;
    if (d.rpcCode !== undefined) this.rpcCode = d.rpcCode;
    if (d.detail !== undefined) this.detail = d.detail;
    if (d.reason !== undefined) this.reason = d.reason;
  }
}
