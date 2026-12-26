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

/** `repairHistory`, and for every message of the result the index of the input message it is, or -1 when it was made up. */
export interface RepairedWithOrigin extends Repaired {
  origin: number[];
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function repairHistory(messages: readonly ChatMessage[]): Repaired {
  const { history, warnings } = repairWithOrigin(messages);
  return { history, warnings };
}

/**
 * `summaryFirst` says whether the first message is a summary the caller knows to be one (a replay knows it from the
 * `compaction` records); left out, a first message that has the exact form of a summary is taken for one.
 */
export function repairWithOrigin(
  messages: readonly ChatMessage[],
  summaryFirst?: boolean,
): RepairedWithOrigin {
  const out: ChatMessage[] = [];
  const origin: number[] = [];
  const put = (m: ChatMessage, from: number): void => {
    out.push(m);
    origin.push(from);
  };
  let open: ToolCall[] = [];
  const used = new Set<string>();
  let interrupted = 0;
  let orphans = 0;
  let duplicates = 0;
  let markers = 0;

  const closeOpen = (): void => {
    for (const c of open) {
      put(interruptedResult(c), -1);
      interrupted++;
    }
    open = [];
  };

  for (const [at, m] of messages.entries()) {
    if (m.role === 'user') {
      closeOpen();
      const before = out[out.length - 1];
      // a user message right after a summary (a compacted history) needs no marker: the summary is not a question.
      // A summary is only ever the FIRST message, so a look-alike anywhere else (a user's own text) is a question.
      const afterSummary =
        out.length === 1 &&
        before?.role === 'user' &&
        (summaryFirst ?? parseSummaryMessage(before) !== undefined);
      if (before?.role === 'user' && !afterSummary) {
        put({ role: 'assistant', content: NO_REPLY_MARKER }, -1);
        markers++;
      }
      put(m, at);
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
        put({ role: 'assistant', content: m.content, toolCalls: calls }, at);
        open = [...calls];
      } else {
        put({ role: 'assistant', content: m.content ?? '' }, at);
      }
    } else if (m.role === 'tool') {
      const i = open.findIndex((c) => c.id === m.toolCallId);
      if (i === -1) {
        orphans++;
        continue;
      }
      open.splice(i, 1);
      put(m, at);
    } else {
      orphans++; // a system message (or anything else) has no place in a stored history
    }
  }
  closeOpen();
  if (out[out.length - 1]?.role === 'user') {
    put({ role: 'assistant', content: NO_REPLY_MARKER }, -1);
    // a history that is only a summary (everything after it was undone) is no question that lost its reply: the
    // marker keeps the history valid, but there is nothing to tell the person
    const onlySummary =
      out.length === 2 && (summaryFirst ?? parseSummaryMessage(out[0]!) !== undefined);
    if (!onlySummary) markers++;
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
  return { history: out, warnings, origin };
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
 * Which part of `history` `trimHistory` keeps: everything from `from` on, and the leading summary when `summary` is
 * set (it is index 0 and `from` is then at least 1). `dropped` is the number of messages cut, `overBudget` as in
 * `trimHistory`.
 */
export interface TrimPlan {
  from: number;
  summary: boolean;
  dropped: number;
  overBudget: boolean;
}

export function trimPlan(
  history: readonly ChatMessage[],
  maxTokens: number,
  reservedTokens = 0,
  summaryFirst?: boolean,
): TrimPlan {
  // a compacted history starts with a genuine summary: it is what the model knows of everything that came before,
  // so it is never the part that is cut (a look-alike typed by the user is an ordinary message and is not pinned;
  // a replay says so with `summaryFirst`, because it knows from the log, not from the text)
  const summary =
    history.length > 0 && (summaryFirst ?? parseSummaryMessage(history[0]!) !== undefined);
  const starts: number[] = [];
  history.forEach((m, i) => {
    if (m.role === 'user' && !(summary && i === 0)) starts.push(i);
  });
  // what follows the summary may begin with the end of a turn the summary cut in two (an answer, a tool result):
  // it counts as a turn of its own, which is the first thing a trim cuts
  if (summary && history.length > 1 && starts[0] !== 1) starts.unshift(1);
  if (starts.length === 0) return { from: 0, summary: false, dropped: 0, overBudget: false };
  const sizes = history.map(messageTokens);
  const raw = maxTokens - (reservedTokens > 0 ? reservedTokens : 0);
  const budget = Number.isNaN(raw) || Number.isNaN(reservedTokens) ? 0 : raw;
  // the summary and the latest turn are kept whatever the budget: `overBudget` then says the request will be too big
  let total = summary ? sizes[0]! : 0;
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
  return { from, summary, dropped: summary ? from - 1 : from, overBudget };
}

/**
 * The newest turns of `history` that fit in `maxTokens` minus `reservedTokens` (estimated: see `estimateTokens`;
 * the reserve is what the request carries besides the history: the system prompt and the tool specs). A turn
 * starts at a user message, so a tool call and its results are never separated, and the latest turn is kept even
 * when it is over the budget on its own (it cannot be cut without breaking it): `overBudget` says so, because
 * the request will then be too big. `dropped` is the number of messages cut. A budget that is not a number
 * keeps only the latest turn. A summary the history starts with (compaction) is never cut: what remains is the
 * summary and the newest turns, and with a budget too small for both, the summary and the latest turn.
 */
export function trimHistory(
  history: readonly ChatMessage[],
  maxTokens: number,
  reservedTokens = 0,
): { history: ChatMessage[]; dropped: number; overBudget: boolean } {
  const p = trimPlan(history, maxTokens, reservedTokens);
  if (p.summary) {
    return {
      history: p.from > 1 ? [history[0]!, ...history.slice(p.from)] : [...history],
      dropped: p.dropped,
      overBudget: p.overBudget,
    };
  }
  return { history: history.slice(p.from), dropped: p.dropped, overBudget: p.overBudget };
}
