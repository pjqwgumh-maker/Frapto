// SPDX-License-Identifier: Apache-2.0

/** Whole minutes until `until`, at least 1 while it is still in the future; 0 once it has passed. */
export function minutesUntil(until: string, now: number): number {
  const ms = Date.parse(until) - now;
  if (Number.isNaN(ms) || ms <= 0) return 0;
  return Math.max(1, Math.ceil(ms / 60_000));
}

export function formatMinutes(minutes: number, lang: string): string {
  return new Intl.RelativeTimeFormat(lang, { numeric: 'always' }).format(minutes, 'minute');
}

export function formatClock(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(lang, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

export function formatMs(ms: number, lang: string): string {
  return new Intl.NumberFormat(lang, {
    style: 'unit',
    unit: 'millisecond',
    unitDisplay: 'short',
    maximumFractionDigits: 0,
  }).format(ms);
}
