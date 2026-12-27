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
