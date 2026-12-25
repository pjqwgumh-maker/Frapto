// SPDX-License-Identifier: Apache-2.0
// Named limits shared by the agent core (Phase 3a plan, Global Constraints).
// `cli.toml` `[limits]` may lower these values but never raise them.

/** Tool calls the model may make in one turn. */
export const MAX_TOOL_CALLS_PER_TURN = 50;

/** Token budget for one session. */
export const SESSION_TOKEN_BUDGET = 2_000_000;
/** Estimate used when the backend reports no usage: one token per CJK character. */
export const TOKENS_PER_CJK_CHAR = 1;
/** Estimate used when the backend reports no usage: four non-CJK characters per token. */
export const CHARS_PER_TOKEN = 4;

/** Largest file `read_file` will open. */
export const MAX_READ_BYTES = 1024 * 1024;
/** Lines `read_file` returns when no window is given. */
export const READ_DEFAULT_LINES = 2_000;
/** Characters kept from one line before it is cut. */
export const READ_MAX_LINE_CHARS = 2_000;

/** `grep`: matches returned, files scanned, wall-clock budget. */
export const GREP_MAX_MATCHES = 200;
export const GREP_MAX_FILES_SCANNED = 20_000;
export const GREP_DEADLINE_MS = 10_000;

/** `glob`: paths returned. */
export const GLOB_MAX_RESULTS = 1_000;

/** Characters of a tool result handed to the model (head + tail). */
export const MAX_TOOL_RESULT_CHARS = 30_000;
export const TOOL_RESULT_HEAD_CHARS = 20_000;
export const TOOL_RESULT_TAIL_CHARS = 10_000;

/** `run_command`: default and maximum timeout, and bytes of output captured. */
export const SHELL_DEFAULT_TIMEOUT_MS = 120_000;
export const SHELL_MAX_TIMEOUT_MS = 600_000;
export const SHELL_MAX_CAPTURE_BYTES = 1024 * 1024;

/** Retries after a stream that broke mid-flight. */
export const STREAM_RETRY_MAX = 1;
