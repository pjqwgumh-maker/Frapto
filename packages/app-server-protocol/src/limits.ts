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

// ---- limits of the schema DSL (schema.ts) ----
// A value arrives as one line, so none of these can be reached by a line within MAX_LINE_BYTES_OUT; they bound the
// work `validate` does on a value that did NOT come through the framing layer (a bug, a test, a hostile caller).

/** The most issues one `validate` call reports; the walk stops when it has this many. */
export const MAX_SCHEMA_ISSUES = 16;
/** The longest string `validate` accepts when the schema names no `max`, in characters (code points). */
export const MAX_STRING_CHARS = MAX_LINE_BYTES_OUT;
/** The longest array `validate` accepts, in elements, whatever the schema says. An element takes 2 bytes ("0,") at least. */
export const MAX_ARRAY_ITEMS = MAX_LINE_BYTES_OUT / 2;
/** The most values (strings, numbers, arrays, objects ...) one `validate` call visits; a shared sub-tree counts every time. */
export const MAX_VALUE_NODES = MAX_LINE_BYTES_OUT / 2;

// ---- limits of the JSON-RPC peer (jsonrpc.ts, errors.ts) ----

/** The longest method name, in characters; a longer one is not a method (and is never looked up). */
export const MAX_METHOD_NAME_CHARS = 64;
/** The most characters of JSON an error's `data` may take; more is cut down to its `code`. */
export const MAX_ERROR_DATA_CHARS = 8192;

// ---- limits of patterns (schema.ts) ----

/** The longest string a schema with a `pattern` accepts, in characters: a pattern is only ever run on text this short. */
export const MAX_PATTERN_INPUT_CHARS = 1024;
/** The most quantifiers (`* + ? {n,m}`) a pattern may have; with no quantified group the match costs at most length^this. */
export const MAX_PATTERN_QUANTIFIERS = 3;
