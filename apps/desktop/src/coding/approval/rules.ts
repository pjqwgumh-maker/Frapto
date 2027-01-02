// SPDX-License-Identifier: Apache-2.0
// What the person may be offered (plan D11). "Always" is a promise about one exact action for the rest of the session,
// so it is offered only when the person can see the WHOLE action and the server can hold it to that one action:
//  - the server said it can be remembered (`canRemember`; an MCP tool never can)
//  - the preview is complete (nothing was cut) and no hidden/control character was escaped (`hazards`) and no
//    look-alike risk (`nonAscii`) is present
// Anything that is not exactly that is "no". The value is data from a peer: a member of the wrong type is "no".
import type { ApprovalRequest } from '@frapto/app-server-client';

export function canOfferAlways(req: ApprovalRequest): boolean {
  if (typeof req !== 'object' || req === null) return false;
  if (req.canRemember !== true) return false;
  if (req.hazards !== 0 || req.nonAscii !== 0) return false;
  if (typeof req.tool !== 'string' || req.tool.startsWith('mcp__')) return false;
  const s = req.summary as unknown;
  if (typeof s !== 'object' || s === null) return false;
  const cut = (s as { previewIncomplete?: unknown }).previewIncomplete;
  return cut === undefined || cut === false;
}
