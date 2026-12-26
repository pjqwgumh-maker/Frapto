// SPDX-License-Identifier: Apache-2.0
//
// The approval bridge: how the agent loop's "may I?" reaches a person on the other end of the connection, and the rule
// that anything that is not a clear "yes" from that person is a "no".
//
//  - the question is a REQUEST of the server (`approval.request`) with the whole action as the TUI shows it; the client
//    answers with one word (`approve`, `reject`, `approve_always`). There is no way to say "do not ask": the answer
//    object is closed, and a word that is not one of the three is a rejection
//  - the answer belongs to one question: it travels under the id the peer made for that request (unguessable, and
//    valid for that one request only). An answer under any other id, a second answer, and an answer after the
//    timeout or the interrupt are dropped by the peer; nothing here ever reads them
//  - no answer in `timeoutMs` (600 s by default), the turn's signal, the end of the session or of the server, and the
//    end of the connection are rejections; the client is told (`approval.cancelled`) when it had been asked
//  - `approve_always` is only an approval when the loop said the call can be remembered
//  - every decision, and every reason it was not one, goes to the audit log
//  - the question is sent after everything that was told before it (the `tool.proposed` of the same call comes first,
//    even when the outbox holds notifications back for a slow reader). The time a person has starts when the question is
//    QUEUED: an outbox that cannot drain does not make a turn wait for ever
//  - a question is ALWAYS asked in a form the protocol carries: what the loop shows can be longer than the protocol's
//    limits (more paths, longer texts), and is then cut, with a visible marker and `previewIncomplete`; a preview that is
//    cut cannot be "remembered". When a question cannot be asked at all (an internal limit) the loop is told nobody was
//    asked (`ApprovalUnavailableError`), which is not the same as "the user said no"
import { ApprovalUnavailableError, type ApprovalDecision, type Approver } from '@frapto/agent-core';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_DIFF_CHARS,
  MAX_ACTION_PATHS,
  MAX_ACTION_PATH_CHARS,
  MAX_ACTION_SUMMARY_CHARS,
  MAX_REASON_CHARS,
  MAX_TOOL_NAME_CHARS,
  RpcClosedError,
  RpcError,
  RpcTimeoutError,
  SERVER_REQUESTS,
  validate,
  type PeerClock,
  type RpcPeer,
} from '@frapto/app-server-protocol';
import { randomBytes } from 'node:crypto';
import { safeToolCallId } from './events.ts';
import type { Outbox } from './outbox.ts';

export type CancelReason = 'interrupt' | 'timeout' | 'session_closed' | 'shutdown' | 'disconnected';

/** Why an approval ended the way it did (a fixed word: no text of the client, no content of the action). */
export type ApprovalCause =
  | 'person'
  | CancelReason
  | 'invalid_answer'
  | 'client_error'
  | 'overloaded'
  | 'unavailable'
  | 'invalid_request';

export interface ApprovalAudit {
  sessionId: string;
  turn: number;
  toolCallId: string;
  tool: string;
  decision: ApprovalDecision;
  cause: ApprovalCause;
}

export interface ApprovalBridgeOptions {
  peer: Pick<RpcPeer, 'request'>;
  outbox: Outbox;
  sessionId: string;
  /** How long a question waits for its answer, from the moment it is queued. */
  timeoutMs: number;
  /** The clock of the timeout (the injected one in tests). */
  clock: PeerClock;
  /** An id nobody can guess (see `makeApprovalIdGenerator`). */
  newApprovalId: () => string;
  audit: (e: ApprovalAudit) => void;
  /** The turn in progress (the loop's question does not say). */
  currentTurn: () => number;
  /** The connection ended while a question was open: the turn that asked must stop. */
  onDisconnected?: () => void;
}

const APPROVAL_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** What a cut text ends with: visible to the person, whatever the text was. */
const CUT_MARK = '…[truncated]';
const REMEMBERED_IDS = 64;
const DECISION = SERVER_REQUESTS['approval.request'].result;

/** Aborts a pending question with the reason it was ended. */
class Cancelled extends Error {
  constructor(readonly why: CancelReason) {
    super('cancelled');
    this.name = 'Cancelled';
  }
}

interface Pending {
  approvalId: string;
  ac: AbortController;
  reason: CancelReason | undefined;
  /** The question reached the peer: the client is told when it is withdrawn. */
  sent: boolean;
}

/** At most `max` characters (code points), ending with a visible marker when something was cut. */
function clip(text: string, max: number, mark: { cut: boolean }): string {
  const chars = [...String(text)];
  if (chars.length <= max) return chars.join('');
  mark.cut = true;
  return chars.slice(0, Math.max(0, max - CUT_MARK.length)).join('') + CUT_MARK;
}

/** The summary of an action as the protocol carries it, and whether anything had to be cut. */
function clampSummary(s: Parameters<Approver['request']>[0]['summary']): {
  value: Record<string, unknown>;
  incomplete: boolean;
} {
  const m = { cut: s.previewIncomplete === true };
  const all = Array.isArray(s.paths) ? s.paths : [];
  const paths = all.slice(0, MAX_ACTION_PATHS).map((p) => clip(p, MAX_ACTION_PATH_CHARS, m));
  const hidden = all.length - paths.length;
  let summary: string;
  if (hidden > 0) {
    m.cut = true;
    const note = ` [+${hidden} more path${hidden === 1 ? '' : 's'} not shown]`;
    summary = clip(s.summary, MAX_ACTION_SUMMARY_CHARS - note.length, { cut: false }) + note;
  } else {
    summary = clip(s.summary, MAX_ACTION_SUMMARY_CHARS, m);
  }
  const value: Record<string, unknown> = { summary, paths };
  if (s.command !== undefined) value['command'] = clip(s.command, MAX_ACTION_COMMAND_CHARS, m);
  if (s.diff !== undefined) value['diff'] = clip(s.diff, MAX_ACTION_DIFF_CHARS, m);
  if (m.cut) value['previewIncomplete'] = true;
  return { value, incomplete: m.cut };
}

/** `ap_` + 8 random bytes + a counter: unique for the process, and the random part is not a function of the counter. */
export function makeApprovalIdGenerator(): () => string {
  let n = 0;
  return () => `ap_${randomBytes(8).toString('hex')}_${++n}`;
}

export class ApprovalBridge implements Approver {
  readonly #o: ApprovalBridgeOptions;
  readonly #pending = new Set<Pending>();
  /** The approval made for a tool call, until the loop has reported its resolution (bounded). */
  readonly #ids = new Map<string, string>();
  #closed = false;

  constructor(o: ApprovalBridgeOptions) {
    this.#o = o;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  /** The approval id of this tool call, when a person was asked. */
  approvalIdFor(toolCallId: string): string | undefined {
    return this.#ids.get(toolCallId);
  }

  #audit(
    req: Parameters<Approver['request']>[0],
    turn: number,
    decision: ApprovalDecision,
    cause: ApprovalCause,
  ): void {
    try {
      this.#o.audit({
        sessionId: this.#o.sessionId,
        turn,
        toolCallId: req.id,
        tool: req.tool,
        decision,
        cause,
      });
    } catch {
      // a log that cannot be written does not change the answer
    }
  }

  async request(
    req: Parameters<Approver['request']>[0],
    signal: AbortSignal,
  ): Promise<ApprovalDecision> {
    const turn = this.#o.currentTurn();
    if (this.#closed || signal.aborted) {
      this.#audit(req, turn, 'reject', this.#closed ? 'session_closed' : 'interrupt');
      return 'reject';
    }
    // nobody can be asked: the loop is told that, which is not a "no" from a person
    const cannotAsk = (cause: ApprovalCause): never => {
      this.#audit(req, turn, 'reject', cause);
      throw new ApprovalUnavailableError();
    };
    let approvalId: string;
    try {
      approvalId = this.#o.newApprovalId();
    } catch {
      approvalId = '';
    }
    if (typeof approvalId !== 'string' || !APPROVAL_ID.test(approvalId)) {
      return cannotAsk('unavailable');
    }
    const toolCallId = safeToolCallId(req.id);
    const shown = clampSummary(req.summary);
    const marker = { cut: false };
    const params = {
      sessionId: this.#o.sessionId,
      approvalId,
      toolCallId,
      turn,
      tool: clip(req.tool, MAX_TOOL_NAME_CHARS, marker),
      summary: shown.value,
      reason: clip(req.reason, MAX_REASON_CHARS, marker),
      // what cannot be shown whole cannot be allowed "always"
      canRemember: req.canRemember === true && !shown.incomplete && !marker.cut,
      hazards: req.hazards,
      nonAscii: req.nonAscii,
      timeoutMs: this.#o.timeoutMs,
    };
    const checked = validate(SERVER_REQUESTS['approval.request'].params, params);
    if (!checked.ok) return cannotAsk('invalid_request');
    const canRemember = params.canRemember;

    const entry: Pending = {
      approvalId,
      ac: new AbortController(),
      reason: undefined,
      sent: false,
    };
    this.#pending.add(entry);
    const cancel = (why: CancelReason): void => {
      entry.reason ??= why;
      entry.ac.abort(new Cancelled(why));
    };
    const onSignal = (): void => cancel('interrupt');
    signal.addEventListener('abort', onSignal, { once: true });
    // the person's time runs from now, whatever the outbox is doing
    const timer = this.#o.clock.setTimeout(() => cancel('timeout'), this.#o.timeoutMs);
    this.#ids.delete(req.id);
    this.#ids.set(req.id, approvalId);
    while (this.#ids.size > REMEMBERED_IDS) {
      this.#ids.delete(this.#ids.keys().next().value as string);
    }
    const done = (decision: ApprovalDecision, cause: ApprovalCause): ApprovalDecision => {
      this.#audit(req, turn, decision, cause);
      return decision;
    };
    try {
      // after everything told before it; ended early by a cancel (the interrupt, the end, the timeout)
      await Promise.race([
        this.#o.outbox.drained(),
        new Promise<never>((_, reject) => {
          entry.ac.signal.addEventListener('abort', () => reject(entry.ac.signal.reason), {
            once: true,
          });
          if (entry.ac.signal.aborted) reject(entry.ac.signal.reason);
        }),
      ]);
      const answered = this.#o.peer.request('approval.request', checked.value, {
        timeoutMs: this.#o.timeoutMs,
        signal: entry.ac.signal,
      });
      entry.sent = true;
      const raw: unknown = await answered;
      const verdict = validate(DECISION, raw);
      if (!verdict.ok) return done('reject', 'invalid_answer');
      const said = verdict.value.decision;
      if (said === 'approve_always' && !canRemember) return done('approve', 'person');
      return done(said, 'person');
    } catch (e) {
      let cause: ApprovalCause;
      if (e instanceof Cancelled) cause = e.why;
      else if (e instanceof RpcTimeoutError) cause = 'timeout';
      else if (e instanceof RpcClosedError) cause = 'disconnected';
      else if (e instanceof RpcError) {
        cause = e.data?.code === 'too_many_pending' ? 'overloaded' : 'client_error';
      } else cause = 'unavailable';
      if (cause === 'disconnected') {
        this.#closed = true;
        try {
          this.#o.onDisconnected?.();
        } catch {
          // nothing to do about it here
        }
      }
      const notable: CancelReason[] = [
        'interrupt',
        'timeout',
        'session_closed',
        'shutdown',
        'disconnected',
      ];
      if (entry.sent && (notable as string[]).includes(cause)) {
        this.#o.outbox.push(this.#o.sessionId, 'approval.cancelled', {
          approvalId,
          reason: cause as CancelReason,
        });
      }
      // a limit of ours is not an answer of the person's
      if (cause === 'overloaded' || cause === 'unavailable') return cannotAsk(cause);
      return done('reject', cause);
    } finally {
      this.#o.clock.clearTimeout(timer);
      signal.removeEventListener('abort', onSignal);
      this.#pending.delete(entry);
    }
  }

  /**
   * Rejects every question that is open, and tells the client why. `session_closed`, `shutdown` and `disconnected` are
   * the end: nothing is asked afterwards. `interrupt` is not (the next turn may ask).
   */
  rejectAll(reason: CancelReason): void {
    if (reason !== 'interrupt' && reason !== 'timeout') this.#closed = true;
    for (const p of [...this.#pending]) {
      p.reason ??= reason;
      p.ac.abort(new Cancelled(reason));
    }
  }
}
