// SPDX-License-Identifier: Apache-2.0

/** Time of day for today's requests, date and time for older ones (a log reaches back days). */
export function formatWhen(iso: string, lang: string, now: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date(now);
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return new Intl.DateTimeFormat(
    lang,
    sameDay
      ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
      : {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        },
  ).format(d);
}

export function formatStamp(iso: string, lang: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(lang, {
    dateStyle: 'medium',
    timeStyle: 'long', // long carries the zone: a log is read across zones and daylight changes
    hourCycle: 'h23',
  }).format(d);
}

export function formatInt(n: number, lang: string): string {
  return new Intl.NumberFormat(lang).format(n);
}

export function formatCost(usd: number, lang: string): string {
  return new Intl.NumberFormat(lang, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(usd);
}
