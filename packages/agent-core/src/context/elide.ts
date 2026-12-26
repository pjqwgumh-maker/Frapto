// SPDX-License-Identifier: Apache-2.0
//
// The step before giving up: when no summary can be had and the context is over the hard limit, the BODIES of the
// oldest tool results are replaced by a one-line stub. The structure (every call still has its result, in the same
// place, with the same id) does not change, only the size. The result is deterministic (the boundary is derived
// from the call id, not random) so the provider's prompt cache survives a reload, and idempotent (a stub is never
// shrunk again).

import { createHash } from 'node:crypto';
import { TOOL_RESULT_END_OPEN, TOOL_RESULT_OPEN } from '../loop.js';
import type { ChatMessage } from '../types.js';
import { estimateHistoryTokens, estimateMessageTokens } from './meter.js';
import { parseToolResult } from './message.js';

/** A stub written by this module: never shrunk again. */
const ELIDED_RE =
  /^\[tool_result [^\n]* — elided to save context \(\d+ characters\)\]\n\[end boundary=[0-9a-f]{16}\]$/;

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128) || '_';

function stubFor(m: ChatMessage & { role: 'tool' }, name: string): string {
  const parsed = parseToolResult(m.content);
  const size = parsed !== undefined ? parsed.body.length : m.content.length;
  const status = parsed?.status ?? 'unknown';
  const boundary = createHash('sha256')
    .update(`elided\0${m.toolCallId}`)
    .digest('hex')
    .slice(0, 16);
  return (
    `${TOOL_RESULT_OPEN}name=${safeName(name)} id=${safeName(m.toolCallId)} status=${status} boundary=${boundary} ` +
    `— elided to save context (${size} characters)]\n${TOOL_RESULT_END_OPEN}${boundary}]`
  );
}

export interface ElisionResult {
  history: ChatMessage[];
  /** Results replaced by a stub. */
  elided: number;
  /** Whether the estimate is now at or below the target. */
  reached: boolean;
  afterTokens: number;
}

/**
 * Replaces the bodies of the oldest tool results, outside the newest `keepRecentTokens`, until the estimate is at or
 * below `targetTokens` (it stops as soon as it is). Other messages are returned as the same objects.
 */
export function elideToolResults(
  history: readonly ChatMessage[],
  o: { keepRecentTokens: number; targetTokens: number },
): ElisionResult {
  const out = [...history];
  let total = estimateHistoryTokens(history);
  let elided = 0;
  if (total > o.targetTokens) {
    // the newest messages that add up to at least `keepRecentTokens` are protected
    let protectedFrom = out.length;
    let suffix = 0;
    while (protectedFrom > 0 && suffix < o.keepRecentTokens) {
      protectedFrom--;
      suffix += estimateMessageTokens(out[protectedFrom]!);
    }
    const names = new Map<string, string>();
    for (const m of history) {
      if (m.role === 'assistant') for (const c of m.toolCalls ?? []) names.set(c.id, c.name);
    }
    for (let i = 0; i < protectedFrom && total > o.targetTokens; i++) {
      const m = out[i]!;
      if (m.role !== 'tool' || ELIDED_RE.test(m.content)) continue;
      const name = names.get(m.toolCallId) ?? parseToolResult(m.content)?.name ?? 'unknown';
      const stub: ChatMessage = {
        role: 'tool',
        toolCallId: m.toolCallId,
        content: stubFor(m, name),
      };
      const saved = estimateMessageTokens(m) - estimateMessageTokens(stub);
      if (saved <= 0 || stub.content.length >= m.content.length) continue;
      out[i] = stub;
      total -= saved;
      elided++;
    }
  }
  const afterTokens = estimateHistoryTokens(out);
  return { history: out, elided, reached: afterTokens <= o.targetTokens, afterTokens };
}
