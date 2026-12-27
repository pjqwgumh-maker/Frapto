// SPDX-License-Identifier: Apache-2.0
//
// Named limits of the MCP client. What a server says (names, descriptions, schemas, results) is untrusted, so
// every size, count and time has a number here. Pinned by limits.test.ts; docs/cli.md mirrors them.

/** At most this many tools are taken from one server (the rest are dropped with a notice). */
export const MAX_TOOLS_PER_SERVER = 64;
/** At most this many MCP tools in a session, over all servers. */
export const MAX_TOOLS_TOTAL = 128;
/** A description (the tool's, or one inside its schema) is cut to this many characters. */
export const MAX_DESCRIPTION_CHARS = 1024;
/** A tool's input schema as JSON text: more bytes than this and the tool is dropped. */
export const MAX_SCHEMA_BYTES = 16_384;
/** Containers (objects and arrays) on the longest path of a schema; the root counts as one. */
export const MAX_SCHEMA_DEPTH = 8;
/** Properties in one `properties` object of a schema. */
export const MAX_SCHEMA_PROPERTIES = 64;
/** The whole tool list of one server, as JSON text. */
export const MAX_DEFINITIONS_BYTES = 262_144;
/** `tools/list` pages followed before giving up. */
export const MAX_LIST_PAGES = 10;
/** A tool result is cut to this many bytes unless `cli.toml` sets a lower one. */
export const MAX_RESULT_BYTES_DEFAULT = 262_144;
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
export const MAX_CALL_TIMEOUT_MS = 600_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
export const MAX_SERVERS = 8;
export const MAX_CONCURRENT_CALLS_PER_SERVER = 4;
/** The tail of a server's stderr that is kept (for the status line and for errors). */
export const STDERR_KEEP_BYTES = 8192;
/** One JSON-RPC line from a server. */
export const MCP_MAX_LINE_BYTES = 8_388_608;
/** Bytes buffered without a newline before the connection is cut. */
export const MCP_MAX_UNTERMINATED_BYTES = 16_777_216;

/** Entries of one `enum` in a schema. */
export const MAX_SCHEMA_ENUM = 256;
/** A tool name as the server gives it. */
export const MAX_TOOL_NAME_CHARS = 128;
/** A tool name as the model sees it (`mcp__<server>__<tool>`). */
export const MAX_MODEL_TOOL_NAME_CHARS = 64;

/** Nesting of arrays and objects in one line from a server; a deeper line is dropped. */
export const MCP_MAX_JSON_DEPTH = 64;
/** Requests to one server that may wait for an answer at the same time (the manager allows far fewer). */
export const MCP_MAX_PENDING_REQUESTS = 32;
/** Answers to the server's own requests that may wait to be written (a server that does not read its input). */
export const MCP_MAX_UNSENT_REPLIES = 64;
/** The longest `nextCursor` followed, in characters. */
export const MCP_MAX_CURSOR_CHARS = 4096;
/** The server's own name and version, as kept, in characters. */
export const MCP_MAX_SERVER_INFO_CHARS = 64;

// What a server may send, per window of time (a hostile server floods; nothing here limits a healthy one).
/** The window the flood limits count in. */
export const MCP_FLOOD_WINDOW_MS = 1000;
/** Lines of any kind from one server in one window; one more stops the server. */
export const MCP_FLOOD_MAX_LINES = 2000;
/** Characters of lines from one server in one window (a line is at most MCP_MAX_LINE_BYTES). */
export const MCP_FLOOD_MAX_BYTES = 67_108_864;
/** Lines too long to read from one server in one window. */
export const MCP_FLOOD_MAX_OVERSIZE = 8;
/** `notifications/tools/list_changed` from one server in one window. */
export const MCP_FLOOD_MAX_LIST_CHANGED = 100;
/** A burst of `list_changed` is announced to the display once per this many milliseconds. */
export const MCP_LIST_CHANGED_DEBOUNCE_MS = 250;
/** `stop()`: how long a server gets to end by itself after its input is closed, and then after SIGTERM. */
export const MCP_STOP_GRACE_MS = 1000;
export const MCP_STOP_TERM_MS = 1000;
/** The same for a server whose start failed (the start answers within STARTUP_TIMEOUT + MCP_START_EXTRA_MS). */
export const MCP_STARTUP_STOP_GRACE_MS = 250;
export const MCP_STARTUP_STOP_TERM_MS = 250;
/** `start()` answers within the longest startup timeout plus this (cleaning up the servers that failed). */
export const MCP_START_EXTRA_MS = 2000;

// Reconnecting a server that ended by itself (McpManager; lazy: only a call starts an attempt).
/** The wait before attempt 1, 2 and 3 (measured from the failure that made the attempt necessary). */
export const MCP_RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000];
/** Attempts per window, successful or not; past this the server is failed for the rest of the session. */
export const MCP_RECONNECT_MAX_ATTEMPTS = 3;
/** The window the attempts are counted in. */
export const MCP_RECONNECT_WINDOW_MS = 600_000;
