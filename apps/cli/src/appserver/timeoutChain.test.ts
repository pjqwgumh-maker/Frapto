// SPDX-License-Identifier: Apache-2.0
// The timeouts of one request nest: the summariser runs inside a server handler, which runs inside the client's
// wait for the answer; an approval waits longer than any handler. Each test imports the REAL constants, so moving
// one of them breaks the order here instead of in a user's session.
import { defaultContextSettings } from '@frapto/agent-core';
import { COMPACT_REQUEST_TIMEOUT_MS, UNDO_REQUEST_TIMEOUT_MS } from '@frapto/app-server-client';
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_TIMER_MS as PROTOCOL_MAX_TIMER_MS,
} from '@frapto/app-server-protocol';
import { MAX_TIMER_MS as RELAY_MAX_TIMER_MS } from '@frapto/relay-client';
import { describe, expect, it } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_SEC } from '../args.ts';
import { SERVER_HANDLER_TIMEOUT_MS } from './server.ts';

describe('timeout chain', () => {
  it('the timeout chain is ordered', () => {
    const summariser = defaultContextSettings().summarizerTimeoutMs;
    expect(summariser).toBeLessThan(SERVER_HANDLER_TIMEOUT_MS);
    expect(SERVER_HANDLER_TIMEOUT_MS).toBeLessThan(COMPACT_REQUEST_TIMEOUT_MS);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeLessThan(UNDO_REQUEST_TIMEOUT_MS);
    expect(UNDO_REQUEST_TIMEOUT_MS).toBeLessThan(COMPACT_REQUEST_TIMEOUT_MS);
    expect(SERVER_HANDLER_TIMEOUT_MS).toBeLessThan(DEFAULT_APPROVAL_TIMEOUT_MS);
    for (const ms of [
      summariser,
      SERVER_HANDLER_TIMEOUT_MS,
      COMPACT_REQUEST_TIMEOUT_MS,
      DEFAULT_APPROVAL_TIMEOUT_MS,
    ]) {
      expect(ms).toBeLessThanOrEqual(PROTOCOL_MAX_TIMER_MS);
    }
  });

  it('the approval timeout in seconds is the one in milliseconds, and the two timer ceilings agree', () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_SEC * 1000).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
    // the protocol package has no dependencies, so it keeps its own copy of the ceiling; only equality is pinned
    expect(PROTOCOL_MAX_TIMER_MS).toBe(RELAY_MAX_TIMER_MS);
    expect(RELAY_MAX_TIMER_MS).toBe(2_147_483_647);
  });
});
