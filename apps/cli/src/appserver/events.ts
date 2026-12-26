// SPDX-License-Identifier: Apache-2.0
//
// The agent loop's events, as protocol notifications. One function, total over `AgentEvent` (a new event type is a
// compile error here), and it builds every notification FIELD BY FIELD from an allow list: nothing the loop adds to an
// event (a fingerprint, the English `detail`, the consumer error count) reaches a client by accident.
//
//  - The loop's texts are display-safe already (terminal-sanitised and redacted, or, for the texts of an action,
//    escaped on purpose). They are passed on as they are: an action summary is NOT escaped a second time. A second
//    redaction (`ctx.redact`) is applied to every free text anyway, so a secret that got past the loop does not get past
//    this layer; relay header values, which the loop does not sanitise, also go through `ctx.sanitise`.
//  - `approval_requested` has no notification: the client is ASKED (`approval.request`, a request that needs an
//    answer) by the approval bridge. The notifications around it are `tool.proposed` and `approval.resolved`.
//  - the ids of tool calls come from the model or the provider; one the protocol cannot carry is changed in a fixed way,
//    the same way in every notification, so that the client can still match them.
import type { AgentEvent } from '@frapto/agent-core';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_DIFF_CHARS,
  MAX_ACTION_PATHS,
  MAX_ACTION_PATH_CHARS,
  MAX_ACTION_SUMMARY_CHARS,
  MAX_ID_LENGTH,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_PREVIEW_CHARS,
  MAX_TOOL_NAME_CHARS,
  type NotificationName,
} from '@frapto/app-server-protocol';
import { cut } from './session.ts';

export interface EventContext {
  sessionId: string;
  /** The turn in progress: the events between `turn_started` and `turn_completed` do not carry it themselves. */
  turn: number;
  /** The approval the bridge made for this tool call, if a person was asked. */
  approvalIdFor?: (toolCallId: string) => string | undefined;
  /** Applied to every free text (default: none; the loop has redacted already). */
  redact?: (text: string) => string;
  /** Applied to the strings of relay headers, which nobody sanitised (default: none). */
  sanitise?: (text: string) => string;
}

export interface Notification {
  method: NotificationName;
  /** Without `sessionId`'s company: `seq` is the outbox's to add. */
  params: Record<string, unknown>;
}

/** What a client is told of a failed turn: one fixed sentence per code, never the loop's words (they may hold peer text). */
const ERROR_TEXT: Record<string, string> = {
  stream_dropped: 'The connection to the model broke while it was answering.',
  stream_idle: 'The model stopped sending data.',
  stream_first_byte: 'The model did not start answering in time.',
  stream_invalid: 'The model sent data that could not be read.',
  stream_too_large: 'The answer of the model was too large.',
  stream_incomplete: 'The answer of the model ended before it was complete.',
  stream_total_timeout: 'The answer of the model took too long.',
  relay_http: 'The relay refused the request.',
  relay_network: 'The relay could not be reached.',
  session_log: 'The session log could not be written; the turn was stopped.',
  hook_failed: 'The turn could not be started.',
  internal: 'An internal error stopped the turn.',
};

const ID_CHARS = /[^A-Za-z0-9_.:-]/g;
const META_CHARS = 200;

/** A tool call id as the protocol carries it: the same input always gives the same output. */
export function safeToolCallId(id: string): string {
  const out = id.replace(ID_CHARS, '_').slice(0, MAX_ID_LENGTH);
  return out === '' ? 'call' : out;
}

const count = (n: unknown): number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;

function usageOf(u: { promptTokens: number; completionTokens: number; estimated?: boolean }) {
  return {
    promptTokens: count(u.promptTokens),
    completionTokens: count(u.completionTokens),
    ...(u.estimated === true ? { estimated: true } : {}),
  };
}

export function agentEventToNotification(e: AgentEvent, ctx: EventContext): Notification | null {
  const redact = ctx.redact ?? ((t: string): string => t);
  const sanitise = ctx.sanitise ?? ((t: string): string => t);
  const text = (t: unknown, max: number): string => cut(redact(String(t)), max);
  const turnNo = Number.isInteger(ctx.turn) ? Math.min(1_000_000_000, Math.max(1, ctx.turn)) : 1;
  const base = { sessionId: ctx.sessionId, turn: turnNo };
  const note = (method: NotificationName, params: Record<string, unknown>): Notification => ({
    method,
    params,
  });

  switch (e.type) {
    case 'turn_started':
      return note('turn.started', { sessionId: ctx.sessionId, turn: e.turn });
    case 'relay_meta': {
      const meta: Record<string, unknown> = {};
      for (const k of ['requestId', 'route', 'target', 'fallbackReason'] as const) {
        const v = e.meta[k];
        if (typeof v === 'string') meta[k] = cut(redact(sanitise(v)), META_CHARS);
      }
      if (e.meta.attempts !== undefined) meta['attempts'] = count(e.meta.attempts);
      return note('relay.meta', { ...base, ...meta });
    }
    case 'message_delta':
      return note('message.delta', { ...base, text: redact(e.text) });
    case 'assistant_message': {
      const whole = redact(e.text);
      const truncated = [...whole].length > MAX_MESSAGE_TEXT_CHARS;
      return note('message.completed', {
        ...base,
        text: truncated ? cut(whole, MAX_MESSAGE_TEXT_CHARS) : whole,
        ...(e.partial === true ? { partial: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      });
    }
    case 'tool_proposed':
      return note('tool.proposed', {
        ...base,
        toolCallId: safeToolCallId(e.id),
        tool: text(e.tool, MAX_TOOL_NAME_CHARS),
        summary: summaryOf(e.summary, redact),
      });
    case 'approval_requested':
      return null;
    case 'approval_resolved': {
      const approvalId = e.decision === 'denied' ? undefined : ctx.approvalIdFor?.(e.id);
      return note('approval.resolved', {
        ...base,
        toolCallId: safeToolCallId(e.id),
        ...(approvalId !== undefined ? { approvalId } : {}),
        decision: e.decision,
      });
    }
    case 'tool_completed':
      return note('tool.completed', {
        ...base,
        toolCallId: safeToolCallId(e.id),
        tool: text(e.tool, MAX_TOOL_NAME_CHARS),
        isError: e.isError === true,
        preview: text(e.preview, MAX_PREVIEW_CHARS),
      });
    case 'retrying':
      return note('turn.retrying', { ...base, reason: text(e.reason, MAX_PREVIEW_CHARS) });
    case 'compaction_started':
      return note('compaction.started', {
        ...base,
        reason: e.reason,
        beforeTokens: count(e.beforeTokens),
      });
    case 'compaction_completed':
      return note('compaction.completed', {
        ...base,
        reason: e.reason,
        method: e.method,
        beforeTokens: count(e.beforeTokens),
        afterTokens: count(e.afterTokens),
        replacedMessages: count(e.replacedMessages),
        generation: count(e.generation),
        usage: usageOf(e.usage),
      });
    case 'compaction_failed':
      return note('compaction.failed', {
        ...base,
        reason: e.reason,
        code: e.code,
        message: text(e.message, MAX_PREVIEW_CHARS),
        fallback: e.fallback,
        ...(e.usage !== undefined ? { usage: usageOf(e.usage) } : {}),
      });
    case 'turn_completed':
      return note('turn.completed', {
        sessionId: ctx.sessionId,
        turn: e.turn,
        stopReason: e.stopReason,
        usage: usageOf(e.usage),
        toolCalls: count(e.toolCalls),
        deniedCount: count(e.deniedCount),
        ...(e.detailCode !== undefined ? { detailCode: e.detailCode } : {}),
        ...(e.compactions !== undefined ? { compactions: count(e.compactions) } : {}),
      });
    case 'error':
      return note('turn.error', {
        ...base,
        code: e.code,
        message: ERROR_TEXT[e.code] ?? ERROR_TEXT['internal'],
        ...(e.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
        ...(typeof e.httpStatus === 'number' &&
        Number.isInteger(e.httpStatus) &&
        e.httpStatus >= 100 &&
        e.httpStatus <= 599
          ? { httpStatus: e.httpStatus }
          : {}),
      });
    default: {
      const unreachable: never = e;
      throw new TypeError(`unmapped event ${String((unreachable as { type?: unknown }).type)}`);
    }
  }
}

/** The texts of an action: redacted and cut at the protocol's limits (a cut says so), never escaped again. */
function summaryOf(
  s: {
    summary: string;
    paths: string[];
    command?: string;
    diff?: string;
    previewIncomplete?: boolean;
  },
  redact: (t: string) => string,
): Record<string, unknown> {
  let incomplete = s.previewIncomplete === true;
  const clip = (t: string, max: number): string => {
    const r = redact(String(t));
    if ([...r].length > max) {
      incomplete = true;
      return cut(r, max);
    }
    return r;
  };
  const paths = (Array.isArray(s.paths) ? s.paths : []).slice(0, MAX_ACTION_PATHS);
  if (Array.isArray(s.paths) && s.paths.length > MAX_ACTION_PATHS) incomplete = true;
  const out: Record<string, unknown> = {
    summary: clip(s.summary, MAX_ACTION_SUMMARY_CHARS),
    paths: paths.map((p) => clip(p, MAX_ACTION_PATH_CHARS)),
  };
  if (s.command !== undefined) out['command'] = clip(s.command, MAX_ACTION_COMMAND_CHARS);
  if (s.diff !== undefined) out['diff'] = clip(s.diff, MAX_ACTION_DIFF_CHARS);
  if (incomplete) out['previewIncomplete'] = true;
  return out;
}
