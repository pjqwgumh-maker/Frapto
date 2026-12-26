// SPDX-License-Identifier: Apache-2.0
// Every size, count and time limit of the app-server protocol, named, in one place. The client and the server
// import the same values; nothing else may hard-code one. boundary.test.ts pins them to the documented table.

/** The longest input line the server accepts (client to server), in bytes, without the newline. */
export const MAX_LINE_BYTES_IN = 1_048_576;
/** The longest output line the server writes (server to client), in bytes, without the newline. */
export const MAX_LINE_BYTES_OUT = 4_194_304;
/** The deepest nesting of arrays and objects in one message. */
export const MAX_JSON_DEPTH = 32;
/** Requests from the client that may be in flight at the same time. */
export const MAX_INFLIGHT_REQUESTS = 32;
/** Requests from the server to the client (approvals) that may be waiting for an answer at the same time. */
export const MAX_PENDING_SERVER_REQUESTS = 8;
/** The most bytes the outgoing queue may hold before the client is cut off. */
export const MAX_QUEUE_BYTES = 8_388_608;
/** The most bytes of text one coalesced `message.delta` notification carries. */
export const MAX_DELTA_CHUNK_BYTES = 16_384;
/** Sessions open in one server process. */
export const MAX_SESSIONS = 8;
/**
 * The longest `session.send` text, in bytes of the text itself, counted BEFORE JSON escaping. The line limit
 * (MAX_LINE_BYTES_IN) still applies to the encoded message: quotes, backslashes and newlines take 2 bytes and other
 * control characters 6, so a text of escape-heavy characters is refused at framing (line too long) before this limit
 * is reached. A text of ordinary characters up to this size fits the line with room for the envelope.
 */
export const MAX_SEND_TEXT_BYTES = 524_288;
/** Protocol errors in a row after which the connection is ended. */
export const MAX_CONSECUTIVE_PROTOCOL_ERRORS = 50;
/** How long an approval may wait for an answer before it is rejected, in milliseconds. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;
/** How long a client waits for the answer to one request, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** The longest string request id, in characters. */
export const MAX_ID_LENGTH = 64;
