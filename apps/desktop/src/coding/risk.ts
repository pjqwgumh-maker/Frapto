// SPDX-License-Identifier: Apache-2.0
//
// How risky an action that the AI asks to run is (plan D10). Computed HERE from the tool and from what the request says about
// itself; the server's own text (`reason`, the model's `summary`) is never read for it, because the model could write
// "this is safe" in it. The level is a word (low / medium / high) and a shape (circle, triangle, square): never a colour only.
//
//  - the base level comes from a closed list of tools; a tool that is not on the list, including every `mcp__` tool, is high
//  - anything that hides or cuts the action raises it by ONE step (a high one stays high): hidden characters (`hazards`), look-alike
//    characters (`nonAscii`), a preview that is not the whole action, an action that cannot be remembered
//  - a count that is not exactly 0, a flag of the wrong type, a request that is not the shape of a request: the worse reading
//    (the flag is raised, or the whole request is "unreadable" and high). It never throws.
import type { ApprovalRequest } from '@frapto/app-server-client';
import { hasHidden } from './hidden';

export type RiskLevel = 'low' | 'medium' | 'high';
export type RiskShape = 'circle' | 'triangle' | 'square';
/** Why a level is what it is, as a word of a closed list. */
export type RiskReason =
  | 'unknown_tool'
  | 'hazards'
  | 'non_ascii'
  | 'incomplete'
  | 'no_remember'
  | 'hidden_chars'
  | 'unreadable';

const BASE: Readonly<Record<string, RiskLevel>> = Object.freeze({
  read_file: 'low',
  list_dir: 'low',
  glob: 'low',
  grep: 'low',
  write_file: 'medium',
  edit_file: 'medium',
  run_command: 'high',
  generate_image: 'high',
  generate_video: 'high',
});

const STEP_UP: Readonly<Record<RiskLevel, RiskLevel>> = Object.freeze({
  low: 'medium',
  medium: 'high',
  high: 'high',
});

export interface RiskDetail {
  level: RiskLevel;
  reasons: RiskReason[];
}

const UNREADABLE = (): RiskDetail => ({ level: 'high', reasons: ['unreadable'] });

function fieldsHidden(summary: Record<string, unknown>): boolean {
  if (hasHidden(summary.summary) || hasHidden(summary.command) || hasHidden(summary.diff))
    return true;
  const paths = summary.paths;
  if (Array.isArray(paths)) {
    // a request has at most 50 paths (protocol); a longer list is itself looked at only up to that much
    for (let i = 0; i < paths.length && i < 1000; i++) if (hasHidden(paths[i])) return true;
  }
  return false;
}

/** The level of a request and the reasons for it. Total: it never throws, and a request it cannot read is high. */
export function riskDetail(req: ApprovalRequest): RiskDetail {
  try {
    if (typeof req !== 'object' || req === null) return UNREADABLE();
    const tool: unknown = req.tool;
    const summary = req.summary as unknown;
    if (typeof tool !== 'string') return UNREADABLE();
    if (typeof summary !== 'object' || summary === null) return UNREADABLE();
    const sum = summary as Record<string, unknown>;

    const reasons: RiskReason[] = [];
    let level: RiskLevel = 'high';
    if (!tool.startsWith('mcp__') && Object.hasOwn(BASE, tool)) level = BASE[tool] as RiskLevel;
    else reasons.push('unknown_tool');

    // each of these is a flag that must be exactly "clean" to be ignored
    const raise = (why: RiskReason) => reasons.push(why);
    if (req.hazards !== 0) raise('hazards');
    if (req.nonAscii !== 0) raise('non_ascii');
    if (sum.previewIncomplete !== undefined && sum.previewIncomplete !== false) raise('incomplete');
    if (req.canRemember !== true) raise('no_remember');
    if (fieldsHidden(sum)) raise('hidden_chars');
    // one step for any number of reasons; "unknown tool" is not a reason to go higher, it is already high
    const raised = reasons.some((r) => r !== 'unknown_tool');
    return { level: raised ? STEP_UP[level] : level, reasons };
  } catch {
    return UNREADABLE();
  }
}

export function riskOf(req: ApprovalRequest): RiskLevel {
  return riskDetail(req).level;
}

const KEYS: Readonly<Record<RiskLevel, string>> = Object.freeze({
  low: 'coding.risk.low',
  medium: 'coding.risk.medium',
  high: 'coding.risk.high',
});
const SHAPES: Readonly<Record<RiskLevel, RiskShape>> = Object.freeze({
  low: 'circle',
  medium: 'triangle',
  high: 'square',
});

/** The word ("Low", "Medium", "High") of a level: the catalogue key. Anything that is not a level reads as high. */
export function riskKey(level: RiskLevel): string {
  return typeof level === 'string' && Object.hasOwn(KEYS, level) ? KEYS[level] : KEYS.high;
}
/** The shape drawn with the word. Anything that is not a level is the square. */
export function riskShape(level: RiskLevel): RiskShape {
  return typeof level === 'string' && Object.hasOwn(SHAPES, level) ? SHAPES[level] : SHAPES.high;
}
/** The one word that labels a risk ("Risk"). */
export const RISK_LABEL_KEY = 'coding.risk.label';

const NOTES: Readonly<Record<RiskLevel, string>> = Object.freeze({
  low: 'coding.risk.low_note',
  medium: 'coding.risk.medium_note',
  high: 'coding.risk.high_note',
});
/** One plain sentence on what the level means. Anything that is not a level reads as the high one. */
export function riskNoteKey(level: RiskLevel): string {
  return typeof level === 'string' && Object.hasOwn(NOTES, level) ? NOTES[level] : NOTES.high;
}
