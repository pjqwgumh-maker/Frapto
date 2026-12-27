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
/** Characters outside the BMP (emoji, rare ideographs) cost one to three tokens; the estimate takes two. */
export const TOKENS_PER_ASTRAL_CHAR = 2;

/** Largest file `read_file` will open. */
export const MAX_READ_BYTES = 1024 * 1024;
/**
 * Largest text `write_file` writes, largest file `edit_file` changes (before and after the edit) and largest
 * existing file `write_file` replaces: a person has to be able to judge the change, and a file this size is
 * held in memory twice.
 */
export const MAX_WRITE_BYTES = 2 * 1024 * 1024;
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

/** The limits as one object: what `ToolContext.limits` and the loop read. `cli.toml` may lower, never raise. */
export interface Limits {
  maxToolCallsPerTurn: number;
  sessionTokenBudget: number;
  /** Wall-clock budget of one `runTurn` (model calls, approvals and tools together). */
  turnWallClockMs: number;
  /** After an abort: how long the loop waits for a tool that was handed the signal before it gives up on it. */
  toolAbortGraceMs: number;
  maxReadBytes: number;
  readDefaultLines: number;
  readMaxLineChars: number;
  grepMaxMatches: number;
  grepMaxFilesScanned: number;
  grepDeadlineMs: number;
  globMaxResults: number;
  maxToolResultChars: number;
  shellDefaultTimeoutMs: number;
  shellMaxTimeoutMs: number;
  shellMaxCaptureBytes: number;
  streamRetryMax: number;
}

/** One turn may take at most an hour. */
export const TURN_WALL_CLOCK_MS = 3_600_000;
/** After an abort a tool gets this long to wind down (kill its process group, ...). */
export const TOOL_ABORT_GRACE_MS = 5_000;

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxToolCallsPerTurn: MAX_TOOL_CALLS_PER_TURN,
  sessionTokenBudget: SESSION_TOKEN_BUDGET,
  turnWallClockMs: TURN_WALL_CLOCK_MS,
  toolAbortGraceMs: TOOL_ABORT_GRACE_MS,
  maxReadBytes: MAX_READ_BYTES,
  readDefaultLines: READ_DEFAULT_LINES,
  readMaxLineChars: READ_MAX_LINE_CHARS,
  grepMaxMatches: GREP_MAX_MATCHES,
  grepMaxFilesScanned: GREP_MAX_FILES_SCANNED,
  grepDeadlineMs: GREP_DEADLINE_MS,
  globMaxResults: GLOB_MAX_RESULTS,
  maxToolResultChars: MAX_TOOL_RESULT_CHARS,
  shellDefaultTimeoutMs: SHELL_DEFAULT_TIMEOUT_MS,
  shellMaxTimeoutMs: SHELL_MAX_TIMEOUT_MS,
  shellMaxCaptureBytes: SHELL_MAX_CAPTURE_BYTES,
  streamRetryMax: STREAM_RETRY_MAX,
});

/** A rough token count for a text of `chars` characters (or a string), from `CHARS_PER_TOKEN`. Pure; rounds up. */
export function estimateChars(text: string | number): number {
  const n = typeof text === 'string' ? text.length : text;
  return n <= 0 ? 0 : Math.ceil(n / CHARS_PER_TOKEN);
}
