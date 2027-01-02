// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { Conversation } from '../../store/types';
import { groupByDay, whenLabel } from './groupByDay';
import { NOW } from './testkit';

const conv = (id: string, updatedAt: number): Conversation => ({
  id,
  title: id,
  route: 'frapto/auto',
  createdAt: updatedAt,
  updatedAt,
});

// Against NOW = 2027-01-02 12:00 UTC (21:00 on the same day in Tokyo):
const T1 = NOW - 3_600_000; //                    01-02 11:00 UTC            Tokyo 01-02 20:00
const T2 = Date.UTC(2027, 0, 1, 23, 30); //       01-01 23:30 UTC            Tokyo 01-02 08:30
const T3 = Date.UTC(2026, 11, 31, 23, 0); //      12-31 23:00 UTC            Tokyo 01-01 08:00
const T4 = Date.UTC(2026, 11, 1, 12, 0); //       12-01                      Tokyo 12-01
const ALL = [conv('a', T1), conv('b', T2), conv('c', T3), conv('d', T4)];

const ids = (g: ReturnType<typeof groupByDay>) =>
  g.map((x) => [x.group, x.items.map((c) => c.id)] as const);

describe('groupByDay', () => {
  it('groups conversations into today, yesterday and older by the injected clock', () => {
    expect(ids(groupByDay(ALL, NOW, 'UTC'))).toEqual([
      ['today', ['a']],
      ['yesterday', ['b']],
      ['older', ['c', 'd']],
    ]);
  });

  it("the day is the person's day: the same instants fall in other groups in another time zone", () => {
    expect(ids(groupByDay(ALL, NOW, 'Asia/Tokyo'))).toEqual([
      ['today', ['a', 'b']],
      ['yesterday', ['c']],
      ['older', ['d']],
    ]);
  });

  it('keeps the store order inside a group and leaves out empty groups', () => {
    const g = groupByDay([conv('y2', T2), conv('y1', T2 - 1000)], NOW, 'UTC');
    expect(ids(g)).toEqual([['yesterday', ['y2', 'y1']]]);
    expect(groupByDay([], NOW, 'UTC')).toEqual([]);
  });

  it('yesterday is a calendar day: across a month end, a leap-less February and a daylight-saving change', () => {
    const march1 = Date.UTC(2027, 2, 1, 0, 30);
    expect(
      ids(
        groupByDay(
          [
            conv('feb28', Date.UTC(2027, 1, 28, 23, 0)),
            conv('feb27', Date.UTC(2027, 1, 27, 23, 0)),
          ],
          march1,
          'UTC',
        ),
      ),
    ).toEqual([
      ['yesterday', ['feb28']],
      ['older', ['feb27']],
    ]);
    // New York went to summer time on 2027-03-14 (a 23 hour day): 11:00 local that day.
    const ny = Date.UTC(2027, 2, 14, 15, 0);
    expect(
      ids(
        groupByDay(
          [
            conv('today', Date.UTC(2027, 2, 14, 5, 0)), //  01:00 EST, the 14th
            conv('yest', Date.UTC(2027, 2, 13, 5, 0)), //   00:00 EST, the 13th
            conv('older', Date.UTC(2027, 2, 13, 4, 59)), // 23:59 EST, the 12th
          ],
          ny,
          'America/New_York',
        ),
      ),
    ).toEqual([
      ['today', ['today']],
      ['yesterday', ['yest']],
      ['older', ['older']],
    ]);
  });

  it('a time after the clock (a clock that was set back) counts as today, never as a missing group', () => {
    expect(ids(groupByDay([conv('f', NOW + 3 * 86_400_000)], NOW, 'UTC'))).toEqual([
      ['today', ['f']],
    ]);
  });

  it('a time that is not a finite number is older and does not throw; an unknown zone falls back', () => {
    expect(ids(groupByDay([conv('n', Number.NaN)], NOW, 'UTC'))).toEqual([['older', ['n']]]);
    expect(() => groupByDay(ALL, NOW, 'Not/AZone')).not.toThrow();
    expect(groupByDay(ALL, NOW, 'Not/AZone').flatMap((g) => g.items)).toHaveLength(4);
  });
});

describe('whenLabel', () => {
  it('today and yesterday show the time of day, older shows the date, in the given zone', () => {
    expect(whenLabel(T2, 'yesterday', 'UTC').text).toBe('23:30');
    expect(whenLabel(T2, 'today', 'Asia/Tokyo').text).toBe('08:30');
    expect(whenLabel(T4, 'older', 'UTC').text).toBe('2026-12-01');
    expect(whenLabel(T3, 'older', 'Asia/Tokyo').text).toBe('2027-01-01');
  });

  it('midnight is 00:00 (a 24 hour clock), and the machine-readable form is the instant itself', () => {
    const midnight = Date.UTC(2027, 0, 2, 0, 0);
    const w = whenLabel(midnight, 'today', 'UTC');
    expect(w.text).toBe('00:00');
    expect(w.iso).toBe('2027-01-02T00:00:00.000Z');
  });

  it('a non-finite time has no label', () => {
    expect(whenLabel(Number.NaN, 'older', 'UTC')).toEqual({ text: '', iso: '' });
  });
});
