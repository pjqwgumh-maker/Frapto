// SPDX-License-Identifier: Apache-2.0
//
// Making a history from a session file safe to send to a model again.
//
// The log is written one record at a time, so a crash (or a file somebody edited) can leave a history that a
// provider refuses: a `tool_calls` message whose results never came, a result nobody asked for, two calls with
// one id. `repairHistory` turns any sequence of messages into one the loop would have produced:
//  - every assistant `tool_calls` entry has exactly one `tool` message after it, before the next message that is
//    not a tool result; a missing one gets a synthetic result (wrapped like any result: it is data);
//  - a tool result with no open call is dropped, so is a second call that reuses an id;
//  - it starts with a user message and never ends on one (the loop closes such a turn with a reply marker; a
//    crash did not get to).
// The repair is deterministic (same input, same output, the synthetic boundary is derived from the call id), so
// loading twice gives the same bytes and the provider's prompt cache stays valid.
//
// `trimHistory` cuts the oldest turns when a history is too long to send. It only ever cuts BEFORE a user
// message, so a call is never separated from its result.

import { createHash } from 'node:crypto';
import { estimateTokens, NO_REPLY_MARKER, wrapToolResult } from '../loop.js';
import { parseSummaryMessage } from '../context/message.js';
import type { ChatMessage, ToolCall } from '../types.js';

export const INTERRUPTED_TEXT = 'interrupted: the session ended before this tool finished';

/** The result put in place of one that never arrived. */
export function interruptedResult(call: ToolCall): ChatMessage {
  const boundary = createHash('sha256')
    .update(`interrupted\0${call.id}`)
    .digest('hex')
    .slice(0, 16);
  return {
    role: 'tool',
    toolCallId: call.id,
    content: wrapToolResult(call.name, call.id, INTERRUPTED_TEXT, true, boundary),
  };
}

export interface Repaired {
  history: ChatMessage[];
  warnings: string[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function repairHistory(messages: readonly ChatMessage[]): Repaired {
  const out: ChatMessage[] = [];
  let open: ToolCall[] = [];
  const used = new Set<string>();
  let interrupted = 0;
  let orphans = 0;
  let duplicates = 0;
  let markers = 0;

  const closeOpen = (): void => {
    for (const c of open) {
      out.push(interruptedResult(c));
      interrupted++;
    }
    open = [];
  };

  for (const m of messages) {
    if (m.role === 'user') {
      closeOpen();
      const before = out[out.length - 1];
      // a user message right after a summary (a compacted history) needs no marker: the summary is not a question
      if (before?.role === 'user' && parseSummaryMessage(before) === undefined) {
        out.push({ role: 'assistant', content: NO_REPLY_MARKER });
        markers++;
      }
      out.push(m);
    } else if (m.role === 'assistant') {
      closeOpen();
      if (out.length === 0) {
        orphans++; // a history starts with the user's message
        continue;
      }
      const calls: ToolCall[] = [];
      for (const c of m.toolCalls ?? []) {
        if (used.has(c.id)) {
          duplicates++;
          continue;
        }
        used.add(c.id);
        calls.push(c);
      }
      if (calls.length > 0) {
        out.push({ role: 'assistant', content: m.content, toolCalls: calls });
        open = [...calls];
      } else {
        out.push({ role: 'assistant', content: m.content ?? '' });
      }
    } else if (m.role === 'tool') {
      const i = open.findIndex((c) => c.id === m.toolCallId);
      if (i === -1) {
        orphans++;
        continue;
      }
      open.splice(i, 1);
      out.push(m);
    } else {
      orphans++; // a system message (or anything else) has no place in a stored history
    }
  }
  closeOpen();
  if (out[out.length - 1]?.role === 'user') {
    out.push({ role: 'assistant', content: NO_REPLY_MARKER });
    markers++;
  }

  const warnings: string[] = [];
  if (interrupted > 0) {
    warnings.push(
      `interrupted: ${plural(interrupted, 'tool call', 'tool calls')} had no result because the session ended ` +
        'before the tool finished; a placeholder result was added',
    );
  }
  if (orphans > 0) {
    warnings.push(
      `${plural(orphans, 'message', 'messages')} that do not fit the conversation (a result nobody asked for, ` +
        'a system message, a reply with no question) were ignored',
    );
  }
  if (duplicates > 0) {
    warnings.push(
      `${plural(duplicates, 'tool call', 'tool calls')} that reused an earlier id were ignored`,
    );
  }
  if (markers > 0) {
    warnings.push(
      `${plural(markers, 'question', 'questions')} had no recorded reply; a "no reply" marker was added`,
    );
  }
  return { history: out, warnings };
}

export function messageTokens(m: ChatMessage): number {
  let n = 4; // framing
  if (m.content !== null) n += estimateTokens(m.content);
  if (m.role === 'assistant' && m.toolCalls) {
    for (const c of m.toolCalls) n += estimateTokens(c.name) + estimateTokens(c.argsJson) + 4;
  }
  return n;
}

/**
 * The newest turns of `history` that fit in `maxTokens` minus `reservedTokens` (estimated: see `estimateTokens`;
 * the reserve is what the request carries besides the history: the system prompt and the tool specs). A turn
 * starts at a user message, so a tool call and its results are never separated, and the latest turn is kept even
 * when it is over the budget on its own (it cannot be cut without breaking it): `overBudget` says so, because
 * the request will then be too big. `dropped` is the number of messages cut. A budget that is not a number
 * keeps only the latest turn.
 */
export function trimHistory(
  history: readonly ChatMessage[],
  maxTokens: number,
  reservedTokens = 0,
): { history: ChatMessage[]; dropped: number; overBudget: boolean } {
  const starts: number[] = [];
  history.forEach((m, i) => {
    if (m.role === 'user') starts.push(i);
  });
  if (starts.length === 0) return { history: [...history], dropped: 0, overBudget: false };
  const sizes = history.map(messageTokens);
  const raw = maxTokens - (reservedTokens > 0 ? reservedTokens : 0);
  const budget = Number.isNaN(raw) || Number.isNaN(reservedTokens) ? 0 : raw;
  let total = 0;
  let from = starts[starts.length - 1]!;
  for (let i = history.length - 1; i >= from; i--) total += sizes[i]!;
  const overBudget = total > budget;
  for (let k = starts.length - 2; k >= 0; k--) {
    const start = starts[k]!;
    let add = 0;
    for (let i = start; i < from; i++) add += sizes[i]!;
    if (total + add > budget) break;
    total += add;
    from = start;
  }
  return { history: history.slice(from), dropped: from, overBudget };
}
