// SPDX-License-Identifier: Apache-2.0
//
// What the ledger of the coding screen shows about a turn and its actions, as plain functions (Phase 4b T15). Everything
// a person reads here is a CODE turned into a key of the catalogue, or text of the peer that has been made fit to show
// (hidden and reversing characters become visible codes, and every piece is capped) before it reaches the page:
//
//  - the line in the margin (the cord) says how far an action or a turn got; "no result yet and the turn is over" is
//    `unknown`, never "done" and never "failed". A turn that is `unknown` says so and says files may have changed; it
//    never carries a word of completion;
//  - the risk is computed from the tool's name and from fields the Desktop itself can check (coding/risk.ts), never from
//    what the model wrote about it;
//  - a diff is cut into lines with a kind. A line it cannot place is a NOTE, never an addition or a removal, and a
//    removed line that happens to start with "-- " is a removal, not a header.
import type { ApprovalRequest } from '@frapto/app-server-client';
import { hasOwn } from './own';
import {
  errorText,
  detailCodeText,
  MAYBE_CHANGED_KEY,
  NOT_RETRIED_KEY,
  sanitizeShown,
  stopReasonText,
  type DetailCodeWord,
  type ErrorCode,
  type StopReasonWord,
} from '../../coding/explain';
import type { ToolView, TurnView } from '../../coding/reducer';
import type { CordState } from '../../ui/Cord';
import type { PatchKind, PatchLine } from '../../ui/Patch';
import type { SlipState } from '../../ui/Slip';

// ---------- the cord ----------

export interface CordView {
  state: CordState;
  /** The catalogue key of the word beside the line. */
  key: string;
}

const C = (state: CordState, key: string): CordView => ({ state, key });

/**
 * How far one action got. `turnRunning`: the turn it belongs to has not ended (an action with no result is then still
 * being worked on; once the turn is over it is not known how it ended).
 */
export function toolCord(tool: ToolView, turnRunning: boolean): CordView {
  const a = tool.approval;
  if (a === 'rejected') return C('rejected', 'coding.cord.rejected'); // a person said no: it did not run
  if (a === 'denied') return C('stopped', 'coding.cord.blocked'); // a rule said no: it did not run
  if (tool.phase === 'completed')
    return tool.isError === true
      ? C('failed', 'coding.cord.failed')
      : C('complete', 'coding.cord.done');
  if (a === 'pending') return C('approving', 'coding.cord.approving');
  // A withdrawn request, or no result and nobody left to bring one: what happened is not known.
  if (a === 'cancelled' || tool.phase === 'unknown' || !turnRunning)
    return C('unknown', 'coding.cord.unknown');
  return C('pending', 'coding.cord.working');
}

/** How far a turn got. A status this file does not know is `unknown`. */
export function turnCord(t: TurnView): CordView {
  switch (t.status) {
    case 'running':
      return C('streaming', 'coding.cord.working');
    case 'complete':
      return t.stopReason === 'max_tool_calls' || t.stopReason === 'budget'
        ? C('partial', 'coding.cord.partial')
        : C('complete', 'coding.cord.done');
    case 'aborted':
      return C('stopped', 'coding.cord.stopped');
    case 'error':
      return C('failed', 'coding.cord.failed');
    case 'unknown':
    default:
      return C('unknown', 'coding.cord.unknown');
  }
}

// ---------- the slip ----------

export interface SlipView {
  state: SlipState;
  /** The word for the state. */
  key: string;
}

/** The slip of an action that was asked about; none when nobody was asked. */
export function slipOf(tool: ToolView): SlipView | undefined {
  switch (tool.approval) {
    case undefined:
      return undefined;
    case 'pending':
      return { state: 'pending', key: 'coding.work.slip.pending' };
    case 'approved':
      return { state: 'approved', key: 'coding.work.slip.approved' };
    case 'rejected':
      return { state: 'rejected', key: 'coding.work.slip.rejected' };
    case 'denied':
      return { state: 'cancelled', key: 'coding.work.slip.denied' };
    case 'cancelled':
    default:
      return { state: 'cancelled', key: 'coding.work.slip.cancelled' };
  }
}

// ---------- the request an action stands for ----------

/**
 * The action as a request, for the risk and the fixed explanation. What the reducer keeps does not include the flags the
 * server sends with a live request (`hazards`, `nonAscii`, `canRemember`), so they are read as "clean": the level of a
 * settled entry is the tool's own plus what the Desktop can see in the fields; the live request (for an action still
 * waiting) is handed in by the caller and is read as it is.
 */
export function requestOf(tool: ToolView): ApprovalRequest {
  const s = tool.summary;
  return {
    sessionId: '',
    approvalId: tool.approvalId ?? '',
    toolCallId: tool.toolCallId,
    turn: 0,
    tool: tool.tool,
    summary: {
      summary: s.summary,
      paths: [...s.paths],
      ...(s.command !== undefined ? { command: s.command } : {}),
      ...(s.diff !== undefined ? { diff: s.diff } : {}),
      previewIncomplete: s.previewIncomplete,
    },
    reason: '',
    canRemember: true,
    hazards: 0,
    nonAscii: 0,
    timeoutMs: 0,
  } as unknown as ApprovalRequest;
}

// ---------- a diff ----------

/** Lines of a diff that are looked at; the rest are counted (`total`) and not drawn. */
export const MAX_DIFF_LINES = 2000;
/** Characters of one diff line that are shown. */
export const MAX_DIFF_LINE_CHARS = 1000;
/** Lines of a diff shown before "show all". */
export const DIFF_FIRST_LINES = 24;

export interface DiffView {
  lines: PatchLine[];
  /** Lines in the diff, drawn or not. */
  total: number;
  /** Hidden or control characters that were turned into visible codes. */
  hidden: number;
}

const NEWLINE = /\r\n|\r|\n/;

function line(kind: PatchKind, raw: string): { l: PatchLine; hidden: number } {
  const s = sanitizeShown(raw, MAX_DIFF_LINE_CHARS);
  return { l: { kind, text: s.text }, hidden: s.hidden };
}

/** A unified diff as lines with a kind. Total: anything that is not a string is an empty diff. */
export function diffLinesOf(diff: string): DiffView {
  if (typeof diff !== 'string' || diff === '') return { lines: [], total: 0, hidden: 0 };
  const all = diff.split(NEWLINE);
  if (all[all.length - 1] === '') all.pop();
  const lines: PatchLine[] = [];
  let hidden = 0;
  // The two header lines are notes only when they come as a pair at the very top; after that, "--- x" is a removal.
  const header = (all[0] ?? '').startsWith('--- ') && (all[1] ?? '').startsWith('+++ ');
  const n = Math.min(all.length, MAX_DIFF_LINES);
  for (let i = 0; i < n; i++) {
    const raw = all[i] ?? '';
    let r: { l: PatchLine; hidden: number };
    if (header && i < 2) r = line('meta', raw);
    else if (raw.startsWith('@@') || raw.startsWith('\\')) r = line('meta', raw);
    else if (raw.startsWith('+')) r = line('add', raw.slice(1));
    else if (raw.startsWith('-')) r = line('del', raw.slice(1));
    else if (raw.startsWith(' ')) r = line('ctx', raw.slice(1));
    else if (raw === '') r = line('ctx', '');
    else r = line('meta', raw); // not a line of a diff it knows: a note, never a change
    lines.push(r.l);
    hidden += r.hidden;
  }
  return { lines, total: all.length, hidden };
}

// ---------- the output of a tool ----------

/** Lines of an output that are kept (a preview is at most 500 characters, so this is never reached by an honest server). */
const MAX_OUTPUT_LINES = 500;
const MAX_OUTPUT_LINE_CHARS = 1000;
/** Lines and characters shown before "show all". */
export const OUTPUT_FIRST_LINES = 6;
export const OUTPUT_FIRST_CHARS = 320;

export function outputLinesOf(preview: string): { lines: string[]; hidden: number } {
  if (typeof preview !== 'string' || preview === '') return { lines: [], hidden: 0 };
  const lines: string[] = [];
  let hidden = 0;
  for (const raw of preview.split(NEWLINE).slice(0, MAX_OUTPUT_LINES)) {
    const s = sanitizeShown(raw, MAX_OUTPUT_LINE_CHARS);
    lines.push(s.text);
    hidden += s.hidden;
  }
  return { lines, hidden };
}

/** The first lines of an output (or all of them), and how many characters are left out. */
export function clipOutput(
  lines: readonly string[],
  open: boolean,
): { lines: string[]; more: number } {
  if (open) return { lines: [...lines], more: 0 };
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (out.length >= OUTPUT_FIRST_LINES || used >= OUTPUT_FIRST_CHARS) break;
    const room = OUTPUT_FIRST_CHARS - used;
    if (l.length > room) {
      let cut = l.slice(0, room);
      const last = cut.charCodeAt(cut.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1); // never between the halves of a pair
      out.push(cut + '…');
      used = OUTPUT_FIRST_CHARS;
      break;
    }
    out.push(l);
    used += l.length + 1;
  }
  const whole = lines.join('\n').length;
  const shown = out
    .map((l, i) => (i === out.length - 1 ? l.replace(/…$/, '') : l))
    .join('\n').length;
  return { lines: out, more: Math.max(0, whole - shown) };
}

// ---------- what is said under a turn ----------

export interface NoteView {
  key: string;
  n?: number;
}

const ERRORS: ReadonlySet<string> = new Set([
  'stream_dropped',
  'stream_idle',
  'stream_first_byte',
  'stream_invalid',
  'stream_too_large',
  'stream_incomplete',
  'stream_total_timeout',
  'relay_http',
  'relay_network',
  'session_log',
  'hook_failed',
  'internal',
  'connection_closed',
  'session_closed',
  'no_answer',
  'protocol_violation',
  'too_fast',
  'invalid_answer',
  'send_refused',
  'turn_in_progress',
  'send_invalid',
  'unexpected',
]);

/** The key of the sentence for a turn's error code; a code it does not know is the generic one. */
function errorKeyOf(code: unknown): string {
  const known = typeof code === 'string' && ERRORS.has(code) ? (code as ErrorCode) : 'unexpected';
  return errorText(known);
}

/**
 * The fixed sentences that go under the answer of a turn, in reading order. Only codes and counts go in: the server's
 * own message is never read.
 */
export function turnNotes(t: TurnView): NoteView[] {
  const out: NoteView[] = [];
  const add = (key: string, n?: number) => out.push(n === undefined ? { key } : { key, n });
  const ran = t.tools.length > 0;
  if (t.status === 'running' && t.stopping) add('coding.ledger.stopping');
  switch (t.status) {
    case 'unknown':
      add('coding.ledger.unknown_note');
      if (t.error !== undefined) add(errorKeyOf(t.error));
      break;
    case 'error':
      add(errorKeyOf(t.error));
      if (ran) add(MAYBE_CHANGED_KEY);
      add(NOT_RETRIED_KEY);
      break;
    case 'aborted':
      add(stopReasonText('aborted'));
      if (t.tools.some((x) => x.phase === 'unknown')) add(MAYBE_CHANGED_KEY);
      break;
    case 'complete': {
      const reason: StopReasonWord =
        t.stopReason !== undefined && hasOwn(STOP_WORDS, t.stopReason) ? t.stopReason : 'complete';
      add(stopReasonText(reason));
      break;
    }
    default:
      break;
  }
  if (t.status !== 'running' && t.detailCode !== undefined)
    add(detailCodeText(t.detailCode as DetailCodeWord));
  if (t.incomplete) add('coding.ledger.incomplete');
  if (t.truncated) add('coding.ledger.answer_cut');
  if (t.toolsDropped > 0) add('coding.ledger.more_dropped', t.toolsDropped);
  return out;
}

const STOP_WORDS: Readonly<Record<StopReasonWord, true>> = {
  complete: true,
  max_tool_calls: true,
  budget: true,
  aborted: true,
  error: true,
};
