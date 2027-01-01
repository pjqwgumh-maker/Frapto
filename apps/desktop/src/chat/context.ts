// SPDX-License-Identifier: Apache-2.0
//
// What is sent to the relay as the conversation so far (D8). Only finished round trips go along: a user
// line whose answer is partial, stopped, of unknown outcome, failed or still pending is left out together
// with that answer, so a cut-off sentence is never fed back to the model and the roles keep alternating.
// When the rest is longer than the limit, the oldest round trips go first; the newest are never skipped to
// make room for an older small one.

import type { ChatMessage } from '@frapto/relay-client/browser';
import type { TurnStatus } from './turn';

/** D8: the history sent with a request is at most this many characters (user text + answers + the new line). */
export const MAX_CONTEXT_CHARS = 48_000;

/** One stored round trip: what the user wrote, what came back, and how it ended. */
export interface Exchange {
  user: string;
  answer: string;
  status: TurnStatus | 'pending';
}

export interface BuiltContext {
  messages: ChatMessage[];
  /** True when complete round trips were left out only because of the limit (the ledger shows a line for it). */
  droppedOlder: boolean;
}

export function buildContext(pairs: readonly Exchange[], next: string): BuiltContext {
  const usable = pairs.filter((p) => p.status === 'complete' && p.answer.trim() !== '');
  // The new line is always sent; the history gets what is left of the limit.
  let room = MAX_CONTEXT_CHARS - next.length;
  let first = usable.length; // index of the oldest exchange that is kept
  for (let i = usable.length - 1; i >= 0; i--) {
    const p = usable[i]!;
    const cost = p.user.length + p.answer.length;
    if (cost > room) break;
    room -= cost;
    first = i;
  }
  const messages: ChatMessage[] = [];
  for (const p of usable.slice(first)) {
    messages.push({ role: 'user', content: p.user }, { role: 'assistant', content: p.answer });
  }
  messages.push({ role: 'user', content: next });
  return { messages, droppedOlder: first > 0 };
}
