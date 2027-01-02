// SPDX-License-Identifier: Apache-2.0
// The approval controller: where the client's `onApprovalRequest` ends up. The rule is the protocol's, kept whole:
//  - a request waits for a PERSON. The only way out with a yes is `decide(id, 'approve' | 'approve_always')`, called
//    from a person's explicit action on the card that shows that request (its exact `approvalId`, and the session when
//    the caller says it). Nothing else in this file produces an approving word: timeout, abort, `cancel`, `rejectAll`,
//    a full table, a repeated or malformed request, a throwing screen and an unknown word are all "reject".
//  - the first answer counts; an id that already ended is never asked again (a late click on an old card cannot
//    decide a new request that reuses the id)
//  - "always" is granted only when `canOfferAlways` says so (rules.ts); otherwise it is a rejection, not a plain yes
//  - at most `MAX_PENDING_SERVER_REQUESTS` wait at once; the next is rejected at once and counted
//  - the audit and the notices carry ids and fixed words only, never the text of the action
//  - nothing is stored anywhere: no "always" outlives the session (the engine keeps it in its own memory)
import type { ApprovalDecision, ApprovalRequest } from '@frapto/app-server-client';
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  MAX_PENDING_SERVER_REQUESTS,
} from '@frapto/app-server-protocol';
import { canOfferAlways } from './rules';

export { canOfferAlways } from './rules';

/** Why a person did not answer (the audit word; the screen maps it to a fixed sentence). */
export type CancelReason =
  | 'cancelled'
  | 'interrupt'
  | 'session_closed'
  | 'shutdown'
  | 'disconnected'
  | 'unmounted'
  | 'ui_error';
export type SettleCause =
  | 'person'
  | 'timeout'
  | 'aborted'
  | 'overflow'
  | 'duplicate'
  | 'invalid_request'
  | 'invalid_decision'
  | 'not_offered'
  | CancelReason;

export interface ApprovalAudit {
  sessionId: string;
  approvalId: string;
  toolCallId: string;
  tool: string;
  decision: ApprovalDecision;
  cause: SettleCause;
}

export interface PendingApproval {
  sessionId: string;
  approvalId: string;
  toolCallId: string;
  req: ApprovalRequest;
  /** Clock time after which it is rejected (for the countdown on the card). */
  deadline: number;
}

export interface ApprovalClock {
  now(): number;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export interface ApprovalControllerOptions {
  clock?: ApprovalClock;
  /** A request was taken (for the session state: the tool is waiting for a person). */
  asked?: (req: ApprovalRequest) => void;
  /** A request ended without a person (for the session state). */
  cancelled?: (sessionId: string, approvalId: string) => void;
  audit?: (a: ApprovalAudit) => void;
}

export interface ApprovalController {
  /** The client's handler. Resolves when a person decides, and as a rejection in every other case. */
  onApprovalRequest(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision>;
  /** Who is waiting, oldest first. The same array until something changes (fit for a store snapshot). */
  pending(): readonly PendingApproval[];
  /** A person's answer. Unknown id, another session, an ended request: nothing happens. */
  decide(approvalId: string, d: ApprovalDecision, sessionId?: string): void;
  cancel(approvalId: string, reason: CancelReason): void;
  rejectAll(reason: CancelReason): void;
  /** How many requests were turned away because eight were waiting. */
  overflowCount(): number;
  subscribe(listener: () => void): () => void;
}

const REMEMBER_ENDED = 512;
const realClock: ApprovalClock = {
  now: () => Date.now(),
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface Entry {
  p: PendingApproval;
  timer: unknown;
  detach: () => void;
  resolve: (d: ApprovalDecision) => void;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function createApprovalController(o: ApprovalControllerOptions = {}): ApprovalController {
  const clock = o.clock ?? realClock;
  const table = new Map<string, Entry>();
  const ended = new Set<string>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PendingApproval[] = [];
  let overflow = 0;

  const safely = (f: () => void): boolean => {
    try {
      f();
      return true;
    } catch {
      return false;
    }
  };
  const notify = (): boolean => {
    snapshot = Object.freeze([...table.values()].map((e) => e.p));
    let ok = true;
    for (const l of [...listeners]) if (!safely(l)) ok = false;
    return ok;
  };
  const record = (r: unknown, decision: ApprovalDecision, cause: SettleCause): void => {
    const q = (typeof r === 'object' && r !== null ? r : {}) as Record<string, unknown>;
    const a: ApprovalAudit = {
      sessionId: str(q['sessionId']),
      approvalId: str(q['approvalId']),
      toolCallId: str(q['toolCallId']),
      tool: str(q['tool']).slice(0, 64),
      decision,
      cause,
    };
    if (o.audit !== undefined) safely(() => o.audit?.(a));
  };

  /** The one exit of a waiting request. The answer is given first; telling anybody is best effort after it. */
  function settle(e: Entry, decision: ApprovalDecision, cause: SettleCause): void {
    if (table.get(e.p.approvalId) !== e) return;
    table.delete(e.p.approvalId);
    ended.add(e.p.approvalId);
    if (ended.size > REMEMBER_ENDED) ended.delete(ended.values().next().value as string);
    if (e.timer !== undefined) clock.clearTimeout(e.timer);
    e.detach();
    e.resolve(decision);
    record(e.p.req, decision, cause);
    if (cause !== 'person' && o.cancelled !== undefined)
      safely(() => o.cancelled?.(e.p.sessionId, e.p.approvalId));
    notify();
  }

  const turnAway = (r: unknown, cause: SettleCause): Promise<ApprovalDecision> => {
    record(r, 'reject', cause);
    return Promise.resolve('reject');
  };

  return {
    onApprovalRequest(req, signal) {
      if (
        typeof req !== 'object' ||
        req === null ||
        !nonEmpty(req.approvalId) ||
        !nonEmpty(req.sessionId) ||
        !nonEmpty(req.toolCallId)
      )
        return turnAway(req, 'invalid_request');
      const id = req.approvalId;
      const t = req.timeoutMs as unknown;
      if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0)
        return turnAway(req, 'invalid_request');
      if (table.has(id) || ended.has(id)) return turnAway(req, 'duplicate');
      if (table.size >= MAX_PENDING_SERVER_REQUESTS) {
        overflow++;
        return turnAway(req, 'overflow');
      }
      if (signal?.aborted === true) return turnAway(req, 'aborted');
      const ms = Math.min(t, DEFAULT_APPROVAL_TIMEOUT_MS);
      return new Promise<ApprovalDecision>((resolve) => {
        const entry: Entry = {
          p: {
            sessionId: req.sessionId,
            approvalId: id,
            toolCallId: req.toolCallId,
            req,
            deadline: clock.now() + ms,
          },
          timer: undefined,
          detach: () => undefined,
          resolve,
        };
        table.set(id, entry);
        entry.timer = clock.setTimeout(() => {
          entry.timer = undefined;
          settle(entry, 'reject', 'timeout');
        }, ms);
        if (typeof signal?.addEventListener === 'function') {
          const onAbort = (): void => settle(entry, 'reject', 'aborted');
          signal.addEventListener('abort', onAbort, { once: true });
          entry.detach = () => signal.removeEventListener('abort', onAbort);
        }
        // the screen must know of it, or nobody can answer: when it cannot be told, nobody is asked
        const told = o.asked === undefined || safely(() => o.asked?.(req));
        if (!notify() || !told) settle(entry, 'reject', 'ui_error');
      });
    },
    pending: () => snapshot,
    decide(approvalId, d, sessionId) {
      const e = table.get(approvalId);
      if (e === undefined) return;
      if (sessionId !== undefined && sessionId !== e.p.sessionId) return;
      // the only place that lets an approving word out, and only for a word the person's action carried
      switch (d) {
        case 'approve':
          settle(e, d, 'person');
          return;
        case 'approve_always':
          if (canOfferAlways(e.p.req)) settle(e, d, 'person');
          else settle(e, 'reject', 'not_offered');
          return;
        case 'reject':
          settle(e, 'reject', 'person');
          return;
        default:
          settle(e, 'reject', 'invalid_decision');
      }
    },
    cancel(approvalId, reason) {
      const e = table.get(approvalId);
      if (e !== undefined) settle(e, 'reject', reason);
    },
    rejectAll(reason) {
      for (const e of [...table.values()]) settle(e, 'reject', reason);
    },
    overflowCount: () => overflow,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
