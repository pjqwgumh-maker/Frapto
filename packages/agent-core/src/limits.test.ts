// SPDX-License-Identifier: Apache-2.0
//
// The named limits are part of what the documentation promises (docs/cli.md): a change is a decision, not an
// accident, so every number is pinned here. `cli.toml` may lower them and never raise them (apps/cli).

import { describe, expect, it } from 'vitest';
import * as L from './limits.js';

describe('named limits', () => {
  it('are the documented numbers', () => {
    expect(L.MAX_TOOL_CALLS_PER_TURN).toBe(50);
    expect(L.SESSION_TOKEN_BUDGET).toBe(2_000_000);
    expect(L.MAX_READ_BYTES).toBe(1024 * 1024);
    expect(L.MAX_WRITE_BYTES).toBe(2 * 1024 * 1024);
    expect(L.READ_DEFAULT_LINES).toBe(2_000);
    expect(L.READ_MAX_LINE_CHARS).toBe(2_000);
    expect(L.GREP_MAX_MATCHES).toBe(200);
    expect(L.GREP_MAX_FILES_SCANNED).toBe(20_000);
    expect(L.GREP_DEADLINE_MS).toBe(10_000);
    expect(L.GLOB_MAX_RESULTS).toBe(1_000);
    expect(L.MAX_TOOL_RESULT_CHARS).toBe(30_000);
    expect(L.TOOL_RESULT_HEAD_CHARS + L.TOOL_RESULT_TAIL_CHARS).toBe(L.MAX_TOOL_RESULT_CHARS);
    expect(L.SHELL_DEFAULT_TIMEOUT_MS).toBe(120_000);
    expect(L.SHELL_MAX_TIMEOUT_MS).toBe(600_000);
    expect(L.SHELL_MAX_CAPTURE_BYTES).toBe(1024 * 1024);
    expect(L.STREAM_RETRY_MAX).toBe(1);
    expect(L.TURN_WALL_CLOCK_MS).toBe(3_600_000);
    expect(L.TOOL_ABORT_GRACE_MS).toBe(5_000);
  });

  it('DEFAULT_LIMITS carries exactly those, and is frozen', () => {
    expect({ ...L.DEFAULT_LIMITS }).toEqual({
      maxToolCallsPerTurn: 50,
      sessionTokenBudget: 2_000_000,
      turnWallClockMs: 3_600_000,
      toolAbortGraceMs: 5_000,
      maxReadBytes: 1024 * 1024,
      readDefaultLines: 2_000,
      readMaxLineChars: 2_000,
      grepMaxMatches: 200,
      grepMaxFilesScanned: 20_000,
      grepDeadlineMs: 10_000,
      globMaxResults: 1_000,
      maxToolResultChars: 30_000,
      shellDefaultTimeoutMs: 120_000,
      shellMaxTimeoutMs: 600_000,
      shellMaxCaptureBytes: 1024 * 1024,
      streamRetryMax: 1,
    });
    expect(Object.isFrozen(L.DEFAULT_LIMITS)).toBe(true);
  });
});
