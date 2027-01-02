// SPDX-License-Identifier: Apache-2.0
// Test support for the ledger flow (T15): turns and tools in the shape the reducer keeps them.
import type { ApprovalRequest } from '@frapto/app-server-client';
import type { ToolView, TurnView } from '../../coding/reducer';

export const tool = (over: Partial<ToolView> = {}): ToolView => ({
  toolCallId: 'call_1',
  tool: 'edit_file',
  summary: {
    summary: 'Fix the typo in the heading',
    paths: ['README.md'],
    previewIncomplete: false,
    clipped: false,
  },
  phase: 'proposed',
  ...over,
});

export const turn = (over: Partial<TurnView> = {}): TurnView => ({
  sendId: 'send_1',
  number: 1,
  status: 'running',
  text: '',
  callStart: undefined,
  truncated: false,
  tools: [],
  toolsDropped: 0,
  outcomeUnknown: false,
  stopping: false,
  incomplete: false,
  asks: [],
  detailChars: 0,
  ...over,
});

/** A request as the approval controller would hold it, for the tests that hand a live one to the entry. */
export function liveRequest(over: Record<string, unknown> = {}): ApprovalRequest {
  return {
    sessionId: 's_abcdefghijklmnop',
    approvalId: 'a:0123456789abcdef:1',
    toolCallId: 'call_1',
    turn: 1,
    tool: 'edit_file',
    summary: { summary: 'Fix the typo', paths: ['README.md'], previewIncomplete: false },
    reason: 'x',
    canRemember: true,
    hazards: 0,
    nonAscii: 0,
    timeoutMs: 600_000,
    ...over,
  } as ApprovalRequest;
}

export const DIFF = [
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1,3 +1,3 @@',
  ' # Frapto',
  '-Teh quick brown fox',
  '+The quick brown fox',
  ' jumps.',
].join('\n');
