// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';

type RequestLog = Schemas['RequestLog'];

/** How many requests one read asks the relay for. */
export const LOG_PAGE = 100;
/** The most rows ever held in memory; older ones are dropped, never kept. */
export const LOG_MAX = 2000;
/** The relay clamps `limit` to this. */
export const LOG_SERVER_MAX = 1000;

export interface LogFilters {
  /** Exact route name; '' means every route. Sent to the relay. */
  route: string;
  /** Only failed requests (status >= 400). Sent to the relay. */
  errors: boolean;
  /** Part of the route, target or request id. Applied here only. */
  query: string;
}

export const noFilters: LogFilters = { route: '', errors: false, query: '' };

export function isFiltered(f: LogFilters): boolean {
  return f.route !== '' || f.errors || f.query.trim() !== '';
}

/**
 * Rows that pass the filters, newest first, at most LOG_MAX. Only route, target and id
 * are searched: nothing else is worth matching (no prompt or reply is ever stored).
 */
export function applyFilters(rows: RequestLog[], f: LogFilters): RequestLog[] {
  const q = f.query.trim().toLowerCase();
  const out: RequestLog[] = [];
  for (const r of rows) {
    if (f.route !== '' && r.route !== f.route) continue;
    if (f.errors && r.status < 400) continue;
    if (
      q !== '' &&
      !r.route.toLowerCase().includes(q) &&
      !r.target.toLowerCase().includes(q) &&
      !r.id.toLowerCase().includes(q)
    ) {
      continue;
    }
    out.push(r);
    if (out.length >= LOG_MAX) break;
  }
  return out;
}

const time = (r: RequestLog): number => {
  const n = Date.parse(r.received_at);
  return Number.isNaN(n) ? 0 : n;
};

/**
 * Adds one request to a newest-first list. One already in the list stays where it is (an
 * event can come again after a reconnect). The list is cut at `max`; the input is not changed.
 */
export function mergeLogs(prev: RequestLog[], incoming: RequestLog, max = LOG_MAX): RequestLog[] {
  if (prev.some((r) => r.id === incoming.id)) return prev.length > max ? prev.slice(0, max) : prev;
  const at = prev.findIndex((r) => time(r) <= time(incoming));
  const next =
    at === -1 ? [...prev, incoming] : [...prev.slice(0, at), incoming, ...prev.slice(at)];
  return next.length > max ? next.slice(0, max) : next;
}

/** Every request of `extra` merged into `base` (both newest first). */
export function mergeAll(base: RequestLog[], extra: RequestLog[], max = LOG_MAX): RequestLog[] {
  if (extra.length === 0) return base.length > max ? base.slice(0, max) : base;
  const seen = new Set(base.map((r) => r.id));
  const add = extra.filter((r) => {
    if (seen.has(r.id)) return false;
    seen.add(r.id); // a burst may carry the same request twice
    return true;
  });
  if (add.length === 0) return base.length > max ? base.slice(0, max) : base;
  return [...base, ...add].sort((a, b) => time(b) - time(a)).slice(0, max);
}

const bySeq = (a: { seq: number }, b: { seq: number }) => a.seq - b.seq;

export function sortedAttempts(r: Pick<RequestLog, 'attempts'>): RequestLog['attempts'] {
  return [...r.attempts].sort(bySeq);
}

/**
 * "bad/m rate_limited → good/m ok": what was tried, in order, as identifiers. The
 * words around it are the caller's (the classes are the relay's own names). On a
 * request that failed, an attempt with no class of its own was not "ok": it carries the
 * request's reason (a canceled request's last attempt is "client_canceled").
 */
export function attemptSummary(
  r: Pick<RequestLog, 'attempts'> & Partial<Pick<RequestLog, 'status' | 'class'>>,
): string {
  const failed = (r.status ?? 0) >= 400;
  return sortedAttempts(r)
    .map((a) => `${a.target} ${a.class ? a.class : failed ? (r.class ?? 'failed') : 'ok'}`)
    .join(' → ');
}
