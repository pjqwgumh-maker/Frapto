// SPDX-License-Identifier: Apache-2.0
// The error table of the app-server protocol: the codes, the FIXED messages that go on the wire, and the `data` an error
// may carry. No Node module: it runs in the browser as well as in the server.
//
// The rule behind every decision here: what a peer sees in an error is decided by this file and by the code that throws,
// never by what the OTHER side sent. So
//   - the wire `message` is a fixed text per code (RPC_ERROR_MESSAGES); an RpcError cannot be given another one, so no
//     path, no stack, no input and no exception text can leak through it;
//   - `data` is typed: a plain-object copy that names a `code` (lower snake case) and holds JSON only, within a depth
//     the receiver accepts and a size cap; anything else is cut down to the code, or dropped.

import { MAX_ERROR_DATA_CHARS } from './limits';
import { s, validate } from './schema';

export const RPC_ERRORS = Object.freeze({
  // JSON-RPC 2.0
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  // the application's (-32000 to -32099 is the range JSON-RPC reserves for it)
  notInitialized: -32001,
  unsupportedVersion: -32002,
  unknownSession: -32003,
  turnInProgress: -32004,
  tooManySessions: -32005,
  sessionClosed: -32006,
  overloaded: -32007,
  relayUnavailable: -32010,
  configError: -32011,
  sessionError: -32012,
  shuttingDown: -32013,
  staleOffer: -32014,
  unsupported: -32015,
} as const);

export type RpcErrorCode = (typeof RPC_ERRORS)[keyof typeof RPC_ERRORS];

/** The text sent as `error.message` for each code. Fixed: a call site cannot choose it. */
export const RPC_ERROR_MESSAGES: Readonly<Record<number, string>> = Object.freeze({
  [RPC_ERRORS.parse]: 'Parse error',
  [RPC_ERRORS.invalidRequest]: 'Invalid request',
  [RPC_ERRORS.methodNotFound]: 'Method not found',
  [RPC_ERRORS.invalidParams]: 'Invalid params',
  [RPC_ERRORS.internal]: 'Internal error',
  [RPC_ERRORS.notInitialized]: 'Not initialized',
  [RPC_ERRORS.unsupportedVersion]: 'Unsupported protocol version',
  [RPC_ERRORS.unknownSession]: 'Unknown session',
  [RPC_ERRORS.turnInProgress]: 'A turn is in progress',
  [RPC_ERRORS.tooManySessions]: 'Too many sessions',
  [RPC_ERRORS.sessionClosed]: 'Session closed',
  [RPC_ERRORS.overloaded]: 'Server busy',
  [RPC_ERRORS.relayUnavailable]: 'Relay unavailable',
  [RPC_ERRORS.configError]: 'Configuration error',
  [RPC_ERRORS.sessionError]: 'Session error',
  [RPC_ERRORS.shuttingDown]: 'Shutting down',
  [RPC_ERRORS.staleOffer]: 'Stale offer',
  [RPC_ERRORS.unsupported]: 'Unsupported',
});

const UNKNOWN_ERROR_MESSAGE = 'Unknown error';
/** The shape of `data.code`: a short lower snake case name. */
const DATA_CODE = /^[a-z][a-z0-9_]{0,47}$/;

/** `data` of an error: always names a `code`; anything else is extra detail, JSON only. */
export type RpcErrorData = { code: string; [k: string]: unknown };

/** The error as it is shaped on the wire, for the depth the receiver will see: the envelope, `error`, then `data`. */
const WIRE_SHAPE = s.object({ error: s.object({ data: s.unknown() }) });

/** The own, data-property value of `code`, or undefined (a getter is never run). */
function readCode(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const d = Object.getOwnPropertyDescriptor(data, 'code');
  if (d === undefined || !('value' in d)) return undefined;
  const v: unknown = d.value;
  return typeof v === 'string' && DATA_CODE.test(v) ? v : undefined;
}

/**
 * Makes `data` safe to put on the wire, or says there is nothing to send. Never throws. The result is a copy.
 *   - no valid `code`: undefined;
 *   - the whole is plain JSON data, within the depth the receiver accepts (counted as it will be on the wire) and
 *     MAX_ERROR_DATA_CHARS characters: the copy;
 *   - otherwise just `{ code }`.
 */
export function sanitiseErrorData(data: unknown): RpcErrorData | undefined {
  const code = readCode(data);
  if (code === undefined) return undefined;
  const only: RpcErrorData = { code };
  const checked = validate(WIRE_SHAPE, { error: { data } });
  if (!checked.ok) return only;
  const copy: unknown = checked.value.error.data;
  if (readCode(copy) !== code) return only;
  let size: number;
  try {
    size = JSON.stringify(copy).length;
  } catch {
    return only;
  }
  return size <= MAX_ERROR_DATA_CHARS ? (copy as RpcErrorData) : only;
}

/** An error with a code of the table, as sent by a handler or received from the peer. */
export class RpcError extends Error {
  readonly code: number;
  declare readonly data?: RpcErrorData; // `declare`: no property at all when there is no data

  /** The message is the table's, whatever happened; the data is sanitised (a copy). */
  constructor(code: number, data?: RpcErrorData) {
    super(RPC_ERROR_MESSAGES[code] ?? UNKNOWN_ERROR_MESSAGE);
    this.name = 'RpcError';
    this.code = code;
    const clean = sanitiseErrorData(data);
    if (clean !== undefined) this.data = clean;
  }
}

/** The connection ended (or the peer was closed) while a request was waiting, or before it was made. */
export class RpcClosedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super('The connection is closed');
    this.name = 'RpcClosedError';
    this.reason = reason;
  }
}

/** The answer to a request did not come within its time. */
export class RpcTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super('The request timed out');
    this.name = 'RpcTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}
