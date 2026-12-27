// SPDX-License-Identifier: Apache-2.0
// The notifications of protocol v1: what the server tells a client, with no answer. Every one names its session and
// carries `seq`, which starts at 1 for each session and rises by exactly 1 with every notification of that session the
// server sends, so a client can tell that none was lost or repeated. They are the agent loop's events (the event contract
// at the top of agent-core's types.ts), one for one; a notification is OPEN (a client keeps and ignores keys it does not
// know) and a client ignores a notification whose name it does not know: that is how v1 grows without a new major version.
//
// A name of the protocol that is not defined yet is RESERVED: `tool.output.delta` (the loop does not stream a tool's
// output). It is not in `NOTIFICATIONS`; the document says it is future, and a server never sends it in v1.

import {
  MAX_DELTA_CHUNK_BYTES,
  MAX_ID_LENGTH,
  MAX_MCP_SERVERS,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_PREVIEW_CHARS,
  MAX_TOOL_NAME_CHARS,
  MAX_WARNING_CHARS,
} from './limits';
import { actionSummary, mcpServerState, open, sessionId, tableOf, usageShape } from './methods';
import type { NotificationSpec } from './jsonrpc';
import { s, type Infer, type Schema, type Shape } from './schema';

export interface NotificationDef<N extends string = string, P extends Schema = Schema> {
  readonly name: N;
  readonly params: P;
}

/** The names that are part of the protocol but not defined in v1. */
export const RESERVED_NOTIFICATIONS: readonly string[] = Object.freeze(['tool.output.delta']);

const seq = s.int({ min: 1, max: Number.MAX_SAFE_INTEGER });
const turn = s.int({ min: 1, max: 1_000_000_000 });
const count = s.int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const id = s.string({ min: 1, max: MAX_ID_LENGTH, pattern: /^[A-Za-z0-9_.:-]+$/ });
const shortText = s.string({ max: MAX_PREVIEW_CHARS });
const reason = s.enumOf(['auto', 'manual', 'overflow'] as const);

function defineNotification<const N extends string, P extends Schema>(
  name: N,
  params: P,
): NotificationDef<N, P> {
  return Object.freeze({ name, params });
}

/** The params of a notification of a session: `sessionId` and `seq` first, then what it says. */
function inSession<S extends Shape>(shape: S) {
  return open({ sessionId, seq, ...shape });
}

export const NOTIFICATIONS = tableOf([
  defineNotification('turn.started', inSession({ turn })),
  defineNotification(
    'relay.meta',
    inSession({
      turn,
      requestId: s.optional(s.string({ max: 200 })),
      route: s.optional(s.string({ max: 200 })),
      target: s.optional(s.string({ max: 200 })),
      attempts: s.optional(count),
      fallbackReason: s.optional(s.string({ max: 200 })),
    }),
  ),
  // a piece of the answer, display-safe; the pieces of one model call add up to `message.completed.text`
  defineNotification(
    'message.delta',
    inSession({ turn, text: s.string({ min: 1, max: MAX_DELTA_CHUNK_BYTES }) }),
  ),
  defineNotification(
    'message.completed',
    inSession({
      turn,
      text: s.string({ max: MAX_MESSAGE_TEXT_CHARS }),
      /** The model call was cut short (an interrupt or an error); the text is what had arrived. */
      partial: s.optional(s.bool()),
      /** The text was longer than MAX_MESSAGE_TEXT_CHARS and was cut. */
      truncated: s.optional(s.bool()),
    }),
  ),
  // the model call broke and is made once more: the client drops the text it showed since the last relay.meta
  defineNotification('turn.retrying', inSession({ turn, reason: shortText })),
  defineNotification(
    'tool.proposed',
    inSession({
      turn,
      toolCallId: id,
      tool: s.string({ max: MAX_TOOL_NAME_CHARS }),
      summary: actionSummary,
    }),
  ),
  defineNotification(
    'approval.resolved',
    inSession({
      turn,
      toolCallId: id,
      /** Absent when no person was asked (a policy `denied`). */
      approvalId: s.optional(id),
      decision: s.enumOf(['approve', 'reject', 'approve_always', 'denied'] as const),
    }),
  ),
  defineNotification(
    'approval.cancelled',
    inSession({
      approvalId: id,
      reason: s.enumOf([
        'interrupt',
        'timeout',
        'session_closed',
        'shutdown',
        'disconnected',
      ] as const),
    }),
  ),
  defineNotification(
    'tool.completed',
    inSession({
      turn,
      toolCallId: id,
      tool: s.string({ max: MAX_TOOL_NAME_CHARS }),
      isError: s.bool(),
      preview: shortText,
    }),
  ),
  defineNotification('compaction.started', inSession({ turn, reason, beforeTokens: count })),
  defineNotification(
    'compaction.completed',
    inSession({
      turn,
      reason,
      method: s.enumOf(['summary', 'elision'] as const),
      beforeTokens: count,
      afterTokens: count,
      replacedMessages: count,
      generation: count,
      usage: usageShape,
    }),
  ),
  defineNotification(
    'compaction.failed',
    inSession({
      turn,
      reason,
      code: s.enumOf([
        'nothing_to_compact',
        'summarizer_failed',
        'summarizer_timeout',
        'summary_invalid',
        'summary_ineffective',
        'aborted',
        'disabled',
        'budget',
        'log_failed',
        'context_full',
      ] as const),
      /** A fixed sentence (English); a client that localises goes by `code`. */
      message: shortText,
      fallback: s.enumOf(['continued', 'elided', 'stopped'] as const),
      usage: s.optional(usageShape),
    }),
  ),
  defineNotification(
    'turn.error',
    inSession({
      turn,
      code: s.enumOf([
        'stream_dropped',
        'stream_idle',
        'stream_first_byte',
        'stream_invalid',
        'stream_too_large',
        'stream_incomplete',
        'stream_total_timeout',
        'relay_http',
        'relay_network',
        'session_log',
        'hook_failed',
        'internal',
      ] as const),
      message: shortText,
      /** The relay may already have received (and billed) the request. */
      outcomeUnknown: s.optional(s.bool()),
      httpStatus: s.optional(s.int({ min: 100, max: 599 })),
    }),
  ),
  defineNotification(
    'turn.completed',
    inSession({
      turn,
      stopReason: s.enumOf(['complete', 'max_tool_calls', 'budget', 'aborted', 'error'] as const),
      usage: usageShape,
      /** Tool calls counted against the per-turn limit: run or refused. */
      toolCalls: count,
      /**
       * Counts every call the agent loop did not run: a refusal by the permission rules, a rejected approval, a call with
       * invalid arguments or an unknown tool name.
       */
      deniedCount: count,
      /** Why the turn stopped early, as a code; the only thing a program branches on. */
      detailCode: s.optional(
        s.enumOf([
          'output_limit',
          'content_filter',
          'tool_call_limit',
          'token_budget',
          'wall_clock',
          'log_broken',
          'checkpoint_failed',
          'context_full',
        ] as const),
      ),
      /** Compactions that succeeded in the turn. */
      compactions: s.optional(count),
    }),
  ),
  // the MCP servers of the session changed state (they start in the background): the whole list, names and states only
  defineNotification(
    'mcp.status',
    inSession({ servers: s.array(mcpServerState, { max: MAX_MCP_SERVERS }) }),
  ),
  defineNotification('session.warning', inSession({ text: s.string({ max: MAX_WARNING_CHARS }) })),
  defineNotification(
    'session.closed',
    inSession({
      reason: s.enumOf([
        'closed',
        'shutdown',
        'disconnected',
        'log_broken',
        'internal_error',
      ] as const),
    }),
  ),
] as const);

export type NotificationName = keyof typeof NOTIFICATIONS;
export type NotificationParams<N extends NotificationName> = Infer<
  (typeof NOTIFICATIONS)[N]['params']
>;

/** The allow list of the CLIENT's peer: the notifications it understands (it ignores any other name). */
export function clientNotificationSpecs(): ReadonlyMap<string, NotificationSpec> {
  return new Map(
    Object.values(NOTIFICATIONS as unknown as Record<string, NotificationDef>).map((d) => [
      d.name,
      { params: d.params },
    ]),
  );
}
