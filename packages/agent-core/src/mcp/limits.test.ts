// SPDX-License-Identifier: Apache-2.0
//
// The MCP limits are part of what the documentation promises: a change is a decision, so every number is pinned.

import { describe, expect, it } from 'vitest';
import * as L from './limits.js';

describe('MCP named limits', () => {
  it('are the documented numbers', () => {
    expect(L.MAX_TOOLS_PER_SERVER).toBe(64);
    expect(L.MAX_TOOLS_TOTAL).toBe(128);
    expect(L.MAX_DESCRIPTION_CHARS).toBe(1024);
    expect(L.MAX_SCHEMA_BYTES).toBe(16_384);
    expect(L.MAX_SCHEMA_DEPTH).toBe(8);
    expect(L.MAX_SCHEMA_PROPERTIES).toBe(64);
    expect(L.MAX_DEFINITIONS_BYTES).toBe(262_144);
    expect(L.MAX_LIST_PAGES).toBe(10);
    expect(L.MAX_RESULT_BYTES_DEFAULT).toBe(262_144);
    expect(L.DEFAULT_CALL_TIMEOUT_MS).toBe(60_000);
    expect(L.MAX_CALL_TIMEOUT_MS).toBe(600_000);
    expect(L.DEFAULT_STARTUP_TIMEOUT_MS).toBe(20_000);
    expect(L.MAX_SERVERS).toBe(8);
    expect(L.MAX_CONCURRENT_CALLS_PER_SERVER).toBe(4);
    expect(L.STDERR_KEEP_BYTES).toBe(8192);
    expect(L.MCP_MAX_LINE_BYTES).toBe(8_388_608);
    expect(L.MCP_MAX_UNTERMINATED_BYTES).toBe(16_777_216);
    expect(L.MAX_SCHEMA_ENUM).toBe(256);
    expect(L.MAX_TOOL_NAME_CHARS).toBe(128);
    expect(L.MAX_MODEL_TOOL_NAME_CHARS).toBe(64);
    expect(L.MCP_MAX_JSON_DEPTH).toBe(64);
    expect(L.MCP_MAX_PENDING_REQUESTS).toBe(32);
    expect(L.MCP_MAX_UNSENT_REPLIES).toBe(64);
    expect(L.MCP_MAX_CURSOR_CHARS).toBe(4096);
    expect(L.MCP_MAX_SERVER_INFO_CHARS).toBe(64);
    expect(L.MCP_FLOOD_WINDOW_MS).toBe(1000);
    expect(L.MCP_FLOOD_MAX_LINES).toBe(2000);
    expect(L.MCP_FLOOD_MAX_BYTES).toBe(67_108_864);
    expect(L.MCP_FLOOD_MAX_OVERSIZE).toBe(8);
    expect(L.MCP_FLOOD_MAX_LIST_CHANGED).toBe(100);
    expect(L.MCP_LIST_CHANGED_DEBOUNCE_MS).toBe(250);
    expect(L.MCP_STOP_GRACE_MS).toBe(1000);
    expect(L.MCP_STOP_TERM_MS).toBe(1000);
    expect(L.MCP_STARTUP_STOP_GRACE_MS).toBe(250);
    expect(L.MCP_STARTUP_STOP_TERM_MS).toBe(250);
    expect(L.MCP_START_EXTRA_MS).toBe(2000);
    expect(L.MCP_RECONNECT_BACKOFF_MS).toEqual([1000, 2000, 4000]);
    expect(L.MCP_RECONNECT_MAX_ATTEMPTS).toBe(3);
    expect(L.MCP_RECONNECT_WINDOW_MS).toBe(600_000);
  });
  it('the reconnect schedule is bounded and ordered', () => {
    // one attempt per failure, as many backoff steps as attempts, each step at least as long as the one before
    expect(L.MCP_RECONNECT_BACKOFF_MS).toHaveLength(L.MCP_RECONNECT_MAX_ATTEMPTS);
    const b = L.MCP_RECONNECT_BACKOFF_MS;
    for (let i = 1; i < b.length; i++) expect(b[i]).toBeGreaterThanOrEqual(b[i - 1] as number);
    // the waits of all attempts together are far below a call's default timeout (a call waits for one attempt)
    const total = b.reduce((x, y) => x + y, 0);
    expect(total).toBeLessThan(L.DEFAULT_CALL_TIMEOUT_MS);
    // the window is longer than the whole schedule, so the cap is a cap per window and not per attempt
    expect(L.MCP_RECONNECT_WINDOW_MS).toBeGreaterThan(total + 3 * L.DEFAULT_STARTUP_TIMEOUT_MS);
  });
  it('are consistent with each other', () => {
    expect(L.MAX_TOOLS_PER_SERVER).toBeLessThanOrEqual(L.MAX_TOOLS_TOTAL);
    expect(L.DEFAULT_CALL_TIMEOUT_MS).toBeLessThanOrEqual(L.MAX_CALL_TIMEOUT_MS);
    expect(L.MCP_MAX_LINE_BYTES).toBeLessThanOrEqual(L.MCP_MAX_UNTERMINATED_BYTES);
    // the in-flight cap is above what the manager lets run (calls plus a listing and the handshake)
    expect(L.MCP_MAX_PENDING_REQUESTS).toBeGreaterThan(L.MAX_CONCURRENT_CALLS_PER_SERVER + 2);
    // a result of the usual cap, as JSON text, fits a line
    expect(L.MAX_RESULT_BYTES_DEFAULT).toBeLessThan(L.MCP_MAX_LINE_BYTES);
    // the flood limits sit above what a healthy server does and one line cannot exceed the byte limit
    expect(L.MCP_FLOOD_MAX_BYTES).toBeGreaterThanOrEqual(L.MCP_MAX_LINE_BYTES);
    expect(L.MCP_FLOOD_MAX_LIST_CHANGED).toBeLessThan(L.MCP_FLOOD_MAX_LINES);
    // a failed start is cleaned up in the 2 seconds the start may take beyond the startup timeout (plus 1 s kill wait)
    expect(L.MCP_STARTUP_STOP_GRACE_MS + L.MCP_STARTUP_STOP_TERM_MS + 1000).toBeLessThanOrEqual(
      L.MCP_START_EXTRA_MS,
    );
  });
});
