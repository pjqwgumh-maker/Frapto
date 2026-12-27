// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_TIMER_MS } from './jsonrpc';
import { DEFAULT_APPROVAL_TIMEOUT_MS, MAX_WARNING_CHARS } from './limits';

describe('limits', () => {
  it('the constants are defined once and the values are unchanged', () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(600_000);
    expect(MAX_WARNING_CHARS).toBe(500);
    expect(MAX_TIMER_MS).toBe(2_147_483_647);
  });
});
