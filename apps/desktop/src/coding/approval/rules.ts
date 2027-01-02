// SPDX-License-Identifier: Apache-2.0
// What the person may be offered (plan D11). "Always" is a promise about one exact action for the rest of the session,
// so it is offered only when the person can see the WHOLE action and the server can hold it to that one action:
//  - the server said it can be remembered (`canRemember`; an MCP tool never can)
//  - the preview is complete (nothing was cut) and no hidden/control character was escaped (`hazards`) and no
//    look-alike risk (`nonAscii`) is present
//  - the Desktop itself did not cut what it shows (a command or description over the display cap, more paths than are
//    listed), did not find a hidden character the server missed, and knows the tool (one of the nine, not a name it guessed)
// Anything that is not exactly that is "no". The value is data from a peer: a member of the wrong type is "no".
import type { ApprovalRequest } from '@frapto/app-server-client';
import { explainAction, explainTool } from '../explain';
import { riskDetail } from '../risk';

export function canOfferAlways(req: ApprovalRequest): boolean {
  if (typeof req !== 'object' || req === null) return false;
  if (req.canRemember !== true) return false;
  if (req.hazards !== 0 || req.nonAscii !== 0) return false;
  if (typeof req.tool !== 'string' || req.tool.startsWith('mcp__')) return false;
  const s = req.summary as unknown;
  if (typeof s !== 'object' || s === null) return false;
  const cut = (s as { previewIncomplete?: unknown }).previewIncomplete;
  if (cut !== undefined && cut !== false) return false;
  // the fifth condition (D11): what the Desktop shows is the whole action. Total: a request it cannot read is "no".
  try {
    if (!explainTool(req.tool).known) return false;
    if (riskDetail(req).reasons.includes('hidden_chars')) return false;
    return !explainAction(req).cutShort;
  } catch {
    return false;
  }
}
