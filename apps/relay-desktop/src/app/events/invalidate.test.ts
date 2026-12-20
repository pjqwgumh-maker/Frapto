// SPDX-License-Identifier: Apache-2.0
import type { EventType, RelayEvent } from '@frapto/api-client';
import { describe, expect, it } from 'vitest';
import { qk } from '../queries/keys';
import { invalidationsFor } from './invalidate';

const table: Record<EventType, unknown[][]> = {
  'request.completed': [qk.logs, qk.health],
  'key.state_changed': [qk.keys, qk.health],
  'breaker.changed': [qk.health],
  'config.reloaded': [qk.config, qk.providers, qk.routes, qk.keys, qk.health],
  'job.updated': [],
};

describe('invalidationsFor', () => {
  it.each(Object.entries(table))('%s', (type, expected) => {
    const e = { seq: 1, ts: '2026-12-20T00:00:00Z', type, data: {} } as unknown as RelayEvent;
    expect(invalidationsFor(e)).toEqual(expected);
  });

  it('covers every EventType (the Record type forces a new entry)', () => {
    expect(Object.keys(table).sort()).toEqual([
      'breaker.changed',
      'config.reloaded',
      'job.updated',
      'key.state_changed',
      'request.completed',
    ]);
  });
});
