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
  });
  it('are consistent with each other', () => {
    expect(L.MAX_TOOLS_PER_SERVER).toBeLessThanOrEqual(L.MAX_TOOLS_TOTAL);
    expect(L.DEFAULT_CALL_TIMEOUT_MS).toBeLessThanOrEqual(L.MAX_CALL_TIMEOUT_MS);
    expect(L.MCP_MAX_LINE_BYTES).toBeLessThanOrEqual(L.MCP_MAX_UNTERMINATED_BYTES);
  });
});
