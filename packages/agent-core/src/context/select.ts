// SPDX-License-Identifier: Apache-2.0
//
// Where may the history be cut? Everything before the cut is replaced by a summary, everything from it on is kept
// word for word, so the cut must not separate an assistant message that asks for tools from the results.
//
// Two definitions of "valid" are used and tested against each other:
//  - `isSafeCut`: the structural rule below, which the cut search uses;
//  - `isValidHistory`: `repairHistory` leaves the history unchanged (it is what the loader would accept).

import { NO_REPLY_MARKER } from '../loop.js';
import { repairHistory, messageTokens } from '../session/history.js';
import type { ChatMessage } from '../types.js';
import { parseSummaryMessage } from './message.js';

/**
 * `i` is a position at which the history may be cut: 0 < i < length (something is replaced and something is kept),
 * the first kept message is not a tool result, and every tool call before `i` already has its result before `i`.
 */
export function isSafeCut(history: readonly ChatMessage[], i: number): boolean {
  return cutPositionOk(history, i) && openCallsBefore(history)[i] === 0;
}

/** The part of the rule about WHERE: inside the history, and the first kept message is not a tool result. */
export function cutPositionOk(history: readonly ChatMessage[], i: number): boolean {
  return Number.isInteger(i) && i > 0 && i < history.length && history[i]!.role !== 'tool';
}

/**
 * The tool calls that still wait for their result before each index, in one pass. This is the only statement of the
 * rule "a cut must not separate a call from its result": `isSafeCut`, the cut search and `assembleCompacted` use it.
 */
export function openCallsBefore(history: readonly ChatMessage[]): number[] {
  const out: number[] = [];
  let open = 0;
  for (const m of history) {
    out.push(open);
    if (m.role === 'assistant') open += m.toolCalls?.length ?? 0;
    else if (m.role === 'tool') open--;
  }
  return out;
}

const sameCalls = (a: ChatMessage, b: ChatMessage): boolean => {
  const x = a.role === 'assistant' ? (a.toolCalls ?? []) : [];
  const y = b.role === 'assistant' ? (b.toolCalls ?? []) : [];
  return (
    x.length === y.length &&
    x.every((c, i) => c.id === y[i]!.id && c.name === y[i]!.name && c.argsJson === y[i]!.argsJson)
  );
};

/**
 * True when `repairHistory` would not change the history: it starts with a user message, calls and results pair,
 * no id repeats, nothing is a system message, and no two user messages touch (except after a summary). A history
 * that ends on a user message is accepted: that is the loop about to answer it.
 */
export function isValidHistory(history: readonly ChatMessage[]): boolean {
  if (history.length === 0) return false;
  const padded: ChatMessage[] =
    history[history.length - 1]!.role === 'user'
      ? [...history, { role: 'assistant', content: NO_REPLY_MARKER }]
      : [...history];
  const { history: repaired, warnings } = repairHistory(padded);
  if (warnings.length > 0 || repaired.length !== padded.length) return false;
  for (let i = 0; i < padded.length; i++) {
    const a = padded[i]!;
    const b = repaired[i]!;
    if (a.role !== b.role) return false;
    if (a.role === 'assistant') {
      if ((a.content ?? '') !== ((b as { content: string | null }).content ?? '')) return false;
      if (!sameCalls(a, b)) return false;
    } else if (a.role === 'tool') {
      if (a.toolCallId !== (b as { toolCallId: string }).toolCallId || a.content !== b.content)
        return false;
    } else if (a.content !== b.content) {
      return false;
    }
  }
  return true;
}

export interface CutPlan {
  /** First message kept verbatim. */
  cut: number;
  /** Indexes (< cut) of messages that stay in front of the tail: the request of the current turn. */
  pinned: number[];
  /** What is replaced, without the pinned messages. */
  replacedTokens: number;
  /** The number of the last turn the summary will cover (the pinned request is not covered). */
  coversThroughTurn: number;
}

/**
 * The LATEST safe cut that still keeps at least `keepRecentTokens` of the newest messages (it moves back from the
 * raw position, never forward). When the cut falls inside the current turn, the user message that started the turn
 * is pinned: the request must stay word for word, whatever the summary says. Returns undefined when nothing
 * worthwhile can be replaced, or the arguments are not usable (including a `currentTurnUserIndex` that is not a
 * user message: losing the user's request silently is worse than not compacting).
 */
export function planCut(
  history: readonly ChatMessage[],
  o: {
    keepRecentTokens: number;
    minReplaceTokens: number;
    currentTurnUserIndex: number | undefined;
  },
): CutPlan | undefined {
  const n = history.length;
  if (n < 2) return undefined;
  const { keepRecentTokens: keep, minReplaceTokens: min, currentTurnUserIndex: cur } = o;
  if (!(keep >= 0) || !Number.isFinite(keep) || Number.isNaN(min)) return undefined;
  if (cur !== undefined) {
    if (!Number.isInteger(cur) || cur < 0 || cur >= n || history[cur]!.role !== 'user')
      return undefined;
  }
  const sizes = history.map(messageTokens);
  // raw: the largest index whose suffix still holds `keep` tokens
  let suffix = 0;
  let raw = -1;
  for (let i = n - 1; i >= 1; i--) {
    suffix += sizes[i]!;
    if (suffix >= keep) {
      raw = i;
      break;
    }
  }
  if (raw === -1) return undefined;
  const open = openCallsBefore(history);
  let cut = -1;
  for (let i = raw; i >= 1; i--) {
    const m = history[i]!;
    if (m.role === 'tool' || open[i] !== 0) continue;
    // a pinned request must not be followed by a second user message
    if (cur !== undefined && cur < i && m.role === 'user') continue;
    cut = i;
    break;
  }
  if (cut === -1) return undefined;
  const pinned = cur !== undefined && cur < cut ? [cur] : [];
  let replaced = 0;
  for (let i = 0; i < cut; i++) if (!pinned.includes(i)) replaced += sizes[i]!;
  if (replaced < min || replaced <= 0) return undefined;
  const first = history[0]!;
  let covers = parseSummaryMessage(first)?.coversThroughTurn ?? 0;
  // The last request in front of the cut (the summary is not one): when it is not pinned and the cut is not at
  // the start of the next request, the cut is inside its turn.
  let lastRequest = -1;
  for (let i = 0; i < cut; i++) {
    const m = history[i]!;
    if (m.role !== 'user' || (i === 0 && parseSummaryMessage(m) !== undefined)) continue;
    lastRequest = i;
    if (!pinned.includes(i)) covers++;
  }
  // A turn counts as covered when ALL of it is summarised. A cut in the middle of a turn (its tool groups are cut
  // in two) leaves that turn half in the summary and half in the kept tail: it is not covered yet. A pinned
  // request is never counted, so the current turn is never covered either way.
  if (lastRequest !== -1 && !pinned.includes(lastRequest) && history[cut]!.role !== 'user')
    covers--;
  return { cut, pinned, replacedTokens: replaced, coversThroughTurn: covers };
}
