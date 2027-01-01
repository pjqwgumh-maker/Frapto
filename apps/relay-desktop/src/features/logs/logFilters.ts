// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { tickKind } from '../dashboard/useRecentRequests';

type RequestLog = Schemas['RequestLog'];

/** How a request ended: served by its first target, served after a fallback, or failed. */
export type Outcome = 'all' | 'ok' | 'fallback' | 'failed';
export type RequestOutcome = Exclude<Outcome, 'all'>;

/** failed: status >= 400. fallback: served, but only after more than one attempt. */
export const outcomeOf: (r: RequestLog) => RequestOutcome = tickKind;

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
  /** How the request ended. Applied here only (`errors` is the one asked of the relay). */
  outcome: Outcome;
  /** The target that served it, exactly; '' means every target. Applied here only. */
  target: string;
}

export const noFilters: LogFilters = {
  route: '',
  errors: false,
  query: '',
  outcome: 'all',
  target: '',
};

export function isFiltered(f: LogFilters): boolean {
  return (
    f.route !== '' || f.errors || f.query.trim() !== '' || f.outcome !== 'all' || f.target !== ''
  );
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
    if (f.target !== '' && r.target !== f.target) continue;
    if (f.outcome !== 'all' && outcomeOf(r) !== f.outcome) continue;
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

export function countsByOutcome(rows: RequestLog[]): Record<RequestOutcome, number> {
  const n: Record<RequestOutcome, number> = { ok: 0, fallback: 0, failed: 0 };
  for (const r of rows) n[outcomeOf(r)]++;
  return n;
}

const time = (r: RequestLog): number => {
  const n = Date.parse(r.received_at);
  return Number.isNaN(n) ? 0 : n;
};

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
