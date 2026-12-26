// SPDX-License-Identifier: Apache-2.0
//
// How big is the next request going to be? Providers report the prompt size of the last call (`usage`); that is
// the best number there is. What was added to the history since is estimated. Without a report (the relay sent
// none, or this is the first call) everything is estimated, which errs high (`estimateTokens`).
//
// An estimate that came back as `usage.estimated` is only a guess dressed as a report: it never replaces a real
// number that is held, and `basis()` says which kind is in use so a screen can say "about".

import { messageTokens } from '../session/history.js';
import type { ChatMessage } from '../types.js';
import { isSaneCount } from './usage.js';

/** The estimate of one message (framing, text and tool calls): the same one `trimHistory` uses. */
export const estimateMessageTokens: (m: ChatMessage) => number = messageTokens;

export function estimateHistoryTokens(history: readonly ChatMessage[]): number {
  let n = 0;
  for (const m of history) n += messageTokens(m);
  return n;
}

interface Observation {
  tokens: number;
  historyLength: number;
  estimated: boolean;
}

export class ContextMeter {
  private obs: Observation | undefined;

  /**
   * The prompt of the call that has just been answered: `promptTokens` was reported (or estimated) for a request
   * that carried the first `historyLength` messages of the history, plus the system prompt and tool specs.
   */
  observe(promptTokens: number, historyLength: number, estimated: boolean): void {
    if (!isSaneCount(promptTokens) || promptTokens === 0) return;
    if (!Number.isInteger(historyLength) || historyLength < 0) return;
    if (estimated && this.obs !== undefined && !this.obs.estimated) return; // a guess never replaces a real one
    this.obs = { tokens: promptTokens, historyLength, estimated };
  }

  /**
   * What the next request will weigh: the last observation plus the messages added after it, or, with no usable
   * observation, `reservedTokens` (system prompt and tool specs) plus the whole history. An observation made for
   * a longer history than this one belongs to another history and is ignored.
   */
  estimateNext(history: readonly ChatMessage[], reservedTokens: number): number {
    const reserve = Number.isFinite(reservedTokens) && reservedTokens > 0 ? reservedTokens : 0;
    const o = this.obs;
    if (o === undefined || o.historyLength > history.length) {
      return reserve + estimateHistoryTokens(history);
    }
    let added = 0;
    for (let i = o.historyLength; i < history.length; i++) added += messageTokens(history[i]!);
    return o.tokens + added;
  }

  basis(): 'none' | 'observed' | 'estimated' {
    return this.obs === undefined ? 'none' : this.obs.estimated ? 'estimated' : 'observed';
  }

  /**
   * Forget the observation. CALL THIS AFTER A COMPACTION (or any replacement of the history by a shorter or
   * different one): the old observation counts messages of the old history, and when the new history is not
   * shorter than that count `estimateNext` would add the new messages on top of the old, much larger, number.
   * Only an observation for a longer history is ignored on its own.
   */
  reset(): void {
    this.obs = undefined;
  }
}
