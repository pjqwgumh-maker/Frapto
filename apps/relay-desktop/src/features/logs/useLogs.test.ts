// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { LOG_MAX } from './logFilters';
import { many } from './testkit';
import { ringReducer } from './useLogs';

const empty = { live: [], pending: [], liveDropped: false, pendingDropped: 0 };

describe('ringReducer', () => {
  it('takes a whole burst in one step, newest first, without duplicates', () => {
    const rows = many(50);
    const s = ringReducer(empty, {
      type: 'add',
      logs: [...rows, rows[3] as (typeof rows)[number]],
    });
    expect(s.live).toHaveLength(50);
    expect(s.live[0]?.id).toBe('r50');
    expect(s.liveDropped).toBe(false);
  });

  it('is a ring: at most LOG_MAX live rows, and it remembers that it let go of some', () => {
    const s = ringReducer(empty, { type: 'add', logs: many(LOG_MAX + 5) });
    expect(s.live).toHaveLength(LOG_MAX);
    expect(s.liveDropped).toBe(true);
  });

  it('counts the pending rows it had to let go of', () => {
    const s = ringReducer(empty, { type: 'hold', logs: many(LOG_MAX + 7) });
    expect(s.pending).toHaveLength(LOG_MAX);
    expect(s.pendingDropped).toBe(7);
  });

  it('release merges the pending rows in and keeps what was dropped on record', () => {
    const held = ringReducer(empty, { type: 'hold', logs: many(LOG_MAX + 7) });
    const s = ringReducer(held, { type: 'release' });
    expect(s.pending).toHaveLength(0);
    expect(s.pendingDropped).toBe(0);
    expect(s.live).toHaveLength(LOG_MAX);
    expect(s.liveDropped).toBe(true);
  });

  it('release with nothing pending changes nothing', () => {
    expect(ringReducer(empty, { type: 'release' })).toBe(empty);
  });
});
