// SPDX-License-Identifier: Apache-2.0

export type RelayUnavailableReason =
  | 'not_running'
  | 'unhealthy'
  | 'unsupported_version'
  | 'insecure_url'
  | 'bad_file'
  | 'bad_env'
  | 'not_a_relay';

/**
 * Finer, machine-readable cause for a TUI or `--debug` (never part of the message, never secret):
 * no_file, stale_pid, refused, timeout, status, transport, not_a_relay, version_mismatch.
 */
export type RelayUnavailableDetail =
  | 'no_file'
  | 'stale_pid'
  | 'refused'
  | 'timeout'
  | 'status'
  | 'transport'
  | 'not_a_relay'
  | 'version_mismatch';

/**
 * The relay cannot be used. The message says what to do next and is built
 * only from fixed text: it never contains the token, the contents of
 * relay.json, a path, or the text of a transport error (any of which can
 * quote the request). There is deliberately no `cause`.
 *
 * `searchedDir` (the run directory that was looked in, when relay.json was
 * the source) is a directory, not a secret; it is a field rather than part
 * of the message so that a caller decides whether to show it.
 */
export class RelayUnavailableError extends Error {
  readonly reason: RelayUnavailableReason;
  readonly detail: RelayUnavailableDetail | undefined;
  readonly searchedDir: string | undefined;

  constructor(
    reason: RelayUnavailableReason,
    message: string,
    extra: { detail?: RelayUnavailableDetail; searchedDir?: string } = {},
  ) {
    super(message);
    this.name = 'RelayUnavailableError';
    this.reason = reason;
    this.detail = extra.detail;
    this.searchedDir = extra.searchedDir;
  }
}

/** What a failed relay answer says about the attempts it made (relay/internal/server/chat.go: attemptInfo). */
export interface RelayAttempt {
  target: string;
  class: string;
}

/**
 * The relay answered a chat call with an error status. `type` is the relay's own (`all_targets_failed`,
 * `bad_request`, `model_not_found`, `request_too_large`, `unauthorized`, ...), `message` is the server's
 * text cut at 500 characters with control characters and the token removed. The class never has a
 * `cause` and never holds the request, so it cannot quote the token.
 */
export class RelayHttpError extends Error {
  readonly status: number;
  readonly type: string;
  readonly attempts: RelayAttempt[] | undefined;
  /**
   * True when the relay may have done (and billed) the work although this error came back: a gateway
   * timeout (502/504), or an answer to a media call that could not be understood. A caller must not send
   * a paid media request again on its own after such an error.
   */
  readonly outcomeUnknown: boolean;

  constructor(
    status: number,
    type: string,
    message: string,
    attempts?: RelayAttempt[],
    outcomeUnknown: boolean = status === 502 || status === 504,
  ) {
    super(message);
    this.outcomeUnknown = outcomeUnknown;
    this.name = 'RelayHttpError';
    this.status = status;
    this.type = type;
    this.attempts = attempts;
  }
}

/**
 * A stream that ended without a completed answer: the connection broke, nothing arrived for too long, or
 * what arrived was not a stream the client can trust (invalid data, over a size cap). Whatever tool calls
 * were being assembled are gone (they are never handed out). The request reached the relay, so what the
 * model or the relay already did is unknown: `outcomeUnknown` is always true here. `first_byte`: no answer
 * headers at all within the first-byte timeout (the relay may still be working on, and billing, the call):
 * do not resend without asking. `partialText` is the
 * visible text received so far (capped at 1 MiB). `total_timeout`: the call went on for longer than the total
 * time allowed (`limits.totalTimeoutMs`), even though bytes may have kept arriving; it is neither an `idle` stall
 * nor the caller stopping (that is an AbortError), and a caller must not send the request again on its own.
 */
export class StreamInterrupted extends Error {
  readonly reason:
    'dropped' | 'idle' | 'first_byte' | 'invalid_data' | 'too_large' | 'total_timeout';
  readonly partialText: string;
  readonly outcomeUnknown = true as const;

  constructor(reason: StreamInterrupted['reason'], message: string, partialText = '') {
    super(message);
    this.name = 'StreamInterrupted';
    this.reason = reason;
    this.partialText = partialText;
  }
}

/**
 * The request could not be exchanged with the relay at all (no answer headers). The message is fixed text:
 * a transport error's own text can quote the URL. `outcomeUnknown` is false only when the connection was
 * never made (refused, host unknown), so nothing can have reached the relay; after a reset or a timeout
 * the relay may have received and started the request.
 */
export class RelayNetworkError extends Error {
  readonly code: string | undefined;
  readonly outcomeUnknown: boolean;

  constructor(message: string, code: string | undefined, outcomeUnknown: boolean) {
    super(message);
    this.name = 'RelayNetworkError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
  }
}

/** The value of an own DATA property: no getter runs, nothing is looked up on the prototype chain. */
function ownValue(o: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && 'value' in d ? d.value : undefined;
}

/**
 * True when the relay refused a chat call because the conversation does not fit the model: its own answer
 * says `context_length` or `request_too_large` as the `type`, or says so for every attempt it made
 * (`attempts[].class`, the relay's `all_targets_failed`). Mixed attempts (one target out of room, another
 * rate limited) are not an overflow: a shorter history may not help.
 *
 * Structural, like agent-core's `classifyBackendError`: the error's `name` and the fields of `RelayHttpError`,
 * read as own data properties (no `instanceof`, which is false for an error made by a second copy of this
 * package; no getter, no prototype lookup). The wording of `message` is never read: a server's text is
 * not a signal, and a model or a tool cannot make an error say this. Never throws (a hostile object whose
 * property reads throw is simply not an overflow).
 */
export function isContextOverflow(e: unknown): boolean {
  try {
    if (typeof e !== 'object' || e === null) return false;
    if (ownValue(e, 'name') !== 'RelayHttpError') return false;
    const status = ownValue(e, 'status');
    const type = ownValue(e, 'type');
    if (typeof status !== 'number' || !Number.isInteger(status) || typeof type !== 'string')
      return false;
    if (type === 'context_length' || type === 'request_too_large') return true;
    const attempts = ownValue(e, 'attempts');
    if (!Array.isArray(attempts) || attempts.length === 0 || attempts.length > 1000) return false;
    for (let i = 0; i < attempts.length; i++) {
      const a: unknown = ownValue(attempts, String(i));
      if (typeof a !== 'object' || a === null) return false;
      if (typeof ownValue(a, 'target') !== 'string') return false;
      if (ownValue(a, 'class') !== 'context_length') return false;
    }
    return true;
  } catch {
    return false;
  }
}
