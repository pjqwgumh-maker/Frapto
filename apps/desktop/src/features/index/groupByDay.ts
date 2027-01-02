// SPDX-License-Identifier: Apache-2.0
//
// Which day a conversation belongs to, as the person counts days: by the calendar in their own time zone,
// against a clock that is handed in (never read here), so the result is the same on any machine and any day.
import type { Conversation } from '../../store/types';

export type DayGroup = 'today' | 'yesterday' | 'older';

export interface DayGroupOf {
  group: DayGroup;
  items: Conversation[];
}

interface Parts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One formatter per zone. An unknown zone name is the machine's own zone, not an error. */
function formatter(timeZone: string | undefined): Intl.DateTimeFormat {
  const key = timeZone ?? '';
  let f = formatters.get(key);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    };
    try {
      f = new Intl.DateTimeFormat('en-US', timeZone ? { ...options, timeZone } : options);
    } catch {
      f = new Intl.DateTimeFormat('en-US', options);
    }
    formatters.set(key, f);
  }
  return f;
}

function partsOf(ms: number, timeZone: string | undefined): Parts | undefined {
  if (!Number.isFinite(ms)) return undefined;
  try {
    const out: Record<string, string> = {};
    for (const p of formatter(timeZone).formatToParts(ms)) out[p.type] = p.value;
    const { year, month, day, hour, minute } = out;
    if (!year || !month || !day || !hour || !minute) return undefined;
    return { year, month, day, hour, minute };
  } catch {
    return undefined; // a time outside what a Date can hold
  }
}

/** `YYYY-MM-DD` of the calendar day `ms` falls on in `timeZone`, or undefined. */
function dayKey(ms: number, timeZone: string | undefined): string | undefined {
  const p = partsOf(ms, timeZone);
  return p ? `${p.year}-${p.month}-${p.day}` : undefined;
}

/** The calendar day before `key`, by the calendar (so a 23 or 25 hour day, or a month end, cannot shift it). */
function dayBefore(key: string): string {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Splits `items` (already in the store's order) into today, yesterday and older, by `updatedAt`, keeping the
 * order inside each group and leaving out a group with nothing in it. A time after `now` (a clock that was
 * set back) counts as today; a time that is not a number counts as older.
 */
export function groupByDay(
  items: readonly Conversation[],
  now: number,
  timeZone?: string,
): DayGroupOf[] {
  const today = dayKey(now, timeZone);
  const yesterday = today ? dayBefore(today) : undefined;
  const buckets: Record<DayGroup, Conversation[]> = { today: [], yesterday: [], older: [] };
  for (const c of items) {
    const k = dayKey(c.updatedAt, timeZone);
    const group: DayGroup =
      !k || !today || !yesterday
        ? 'older'
        : k >= today
          ? 'today'
          : k === yesterday
            ? 'yesterday'
            : 'older';
    buckets[group].push(c);
  }
  return (['today', 'yesterday', 'older'] as const)
    .filter((g) => buckets[g].length > 0)
    .map((g) => ({ group: g, items: buckets[g] }));
}

/**
 * The small line under a title: the time of day on a 24 hour clock for today and yesterday, the date
 * (`YYYY-MM-DD`, the same in every language) for older ones. `iso` is the instant itself for `<time>`.
 */
export function whenLabel(
  ms: number,
  group: DayGroup,
  timeZone?: string,
): { text: string; iso: string } {
  const p = partsOf(ms, timeZone);
  if (!p) return { text: '', iso: '' };
  return {
    text: group === 'older' ? `${p.year}-${p.month}-${p.day}` : `${p.hour}:${p.minute}`,
    iso: new Date(ms).toISOString(),
  };
}
