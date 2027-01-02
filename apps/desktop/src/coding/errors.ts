// SPDX-License-Identifier: Apache-2.0
// What the coding screen's plumbing throws. A CodingError is a CODE from a closed list and a fixed sentence: it
// never holds text that came from the shell, the child process or the peer (no `cause`, no detail). The same
// rule as StoreError in ../store/types.ts.
import { AppServerClientError } from '@frapto/app-server-client';

export type CodingErrorCode =
  /** No usable Node.js (missing or too old), or the bundled CLI is not there. Nothing was started. */
  | 'node_missing'
  /** The child could not be started (any other reason). */
  | 'start_failed'
  /** The child is not running (any more). What was being written may or may not have arrived. */
  | 'closed'
  /** The shell (or this side) refused what was sent; nothing reached the child. */
  | 'refused'
  /** The shell answered in a way that is not one of its documented answers. */
  | 'unavailable';

const MESSAGES: Readonly<Record<CodingErrorCode, string>> = Object.freeze({
  node_missing: 'Node.js is not available',
  start_failed: 'The app-server could not be started',
  closed: 'The app-server is not running',
  refused: 'The request was refused',
  unavailable: 'The app-server is not available',
});

export class CodingError extends Error {
  readonly code: CodingErrorCode;
  constructor(code: CodingErrorCode) {
    super(MESSAGES[code]);
    this.name = 'CodingError';
    this.code = code;
  }
}

/** The shell's rejection of `appserver_start` as a fixed code. Anything unexpected is `start_failed`. */
export function startErrorCode(rejection: unknown): CodingErrorCode {
  if (rejection === 'not_found') return 'node_missing';
  if (rejection === 'refused') return 'refused';
  return 'start_failed';
}

/** The shell's rejection of `appserver_write` as a fixed code. Anything unexpected is `unavailable`. */
export function writeErrorCode(rejection: unknown): CodingErrorCode {
  if (rejection === 'not_running') return 'closed';
  if (rejection === 'refused' || rejection === 'invalid' || rejection === 'too_large') {
    return 'refused';
  }
  return 'unavailable';
}

/**
 * Whether a failure leaves it UNKNOWN if the request took effect. A timeout, a closed connection, a broken
 * protocol, an answer that does not fit the schema: the server may have done the work (changed files, run a
 * command), so the screen says "result unknown" and never "done" or "failed" (and never retries by itself).
 * Only what was refused before anything was sent, or answered with an error by the server, is known. Anything
 * that is not one of our own errors is unknown too.
 */
export function isOutcomeUnknown(e: unknown): boolean {
  if (e instanceof AppServerClientError) {
    return !(
      e.code === 'invalid_argument' ||
      e.code === 'version_mismatch' ||
      e.code === 'turn_in_progress' ||
      e.code === 'rpc'
    );
  }
  if (e instanceof CodingError) return e.code === 'closed' || e.code === 'unavailable';
  return true;
}

/**
 * The folder the server says it opened (`session.start` result `cwd`) against the folder the person chose.
 * The shell checked the chosen folder before the server started, and a folder can be swapped for a link in
 * between: the session is used only when the two are the same string, byte for byte.
 */
export function sameRealCwd(allowed: string, reported: unknown): boolean {
  return typeof allowed === 'string' && allowed !== '' && allowed === reported;
}
