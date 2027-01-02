// SPDX-License-Identifier: Apache-2.0
//
// What the coding screen SAYS (plan D14, D16, D15): a code or a closed name in, a key of the catalogue out. Nothing the
// peer wrote becomes a sentence here:
//
//  - the sentence about a proposed call comes from the TOOL NAME, looked up in a closed list (exact match, own property only);
//    a name that is not on the list, however it is spelled, gets the generic "outside tool, not trusted" sentence;
//  - the model's own words (`summary`) and the action's fields (paths, command) are shown SEPARATELY, as plain text, cleaned
//    (hidden characters become visible codes) and capped; they are never placed inside a sentence, never read as markup, and
//    never stand in for the fixed sentence;
//  - the server's free sentences (`turn.error.message`, `turn.retrying.reason`, `session.warning` text, the approval `reason`)
//    are not read at all: the screen goes by the CODE;
//  - every lookup is total: an unknown or hostile code reads as the generic wording, never as its own text.
// Nothing here says that anything is safe. It says what the action will do, and how much care it needs.
import type { ApprovalRequest } from '@frapto/app-server-client';
import { HIDDEN_CHAR } from './hidden';
import { riskDetail, type RiskLevel, type RiskReason } from './risk';

// ---------- a lookup that cannot be fooled by `__proto__` or `constructor` ----------

function pick<K extends string>(
  table: Readonly<Record<K, string>>,
  word: unknown,
  fallback: string,
): string {
  return typeof word === 'string' && Object.hasOwn(table, word) ? table[word as K] : fallback;
}

// ---------- the tool of a proposed call ----------

export type ToolName =
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'list_dir'
  | 'glob'
  | 'grep'
  | 'run_command'
  | 'generate_image'
  | 'generate_video';

const EXPLAIN: Readonly<Record<ToolName, string>> = Object.freeze({
  read_file: 'coding.explain.read_file',
  write_file: 'coding.explain.write_file',
  edit_file: 'coding.explain.edit_file',
  list_dir: 'coding.explain.list_dir',
  glob: 'coding.explain.glob',
  grep: 'coding.explain.grep',
  run_command: 'coding.explain.run_command',
  generate_image: 'coding.explain.generate_image',
  generate_video: 'coding.explain.generate_video',
});
const TOOL_NAME: Readonly<Record<ToolName, string>> = Object.freeze({
  read_file: 'coding.tool.read_file',
  write_file: 'coding.tool.write_file',
  edit_file: 'coding.tool.edit_file',
  list_dir: 'coding.tool.list_dir',
  glob: 'coding.tool.glob',
  grep: 'coding.tool.grep',
  run_command: 'coding.tool.run_command',
  generate_image: 'coding.tool.generate_image',
  generate_video: 'coding.tool.generate_video',
});

export interface ToolExplanation {
  /** The sentence of what the tool will do. */
  key: string;
  /** The short name of the tool ("Read a file"). */
  nameKey: string;
  /** False for anything that is not one of the nine tools: the screen treats it as outside and not trusted. */
  known: boolean;
}

/** The fixed explanation of a tool. An `mcp__` tool, an empty, very long or odd name, and a non-string are all "outside tool". */
export function explainTool(tool: string): ToolExplanation {
  if (typeof tool === 'string' && !tool.startsWith('mcp__') && Object.hasOwn(EXPLAIN, tool)) {
    return { key: EXPLAIN[tool as ToolName], nameKey: TOOL_NAME[tool as ToolName], known: true };
  }
  return { key: 'coding.explain.unknown', nameKey: 'coding.tool.unknown', known: false };
}

// ---------- text of the peer that is shown ----------

/** Characters of one shown field (a path, a command, the model's description); longer is cut and marked. */
export const MAX_SHOWN_CHARS = 1000;
/** Paths named in the explanation; the rest are counted. */
export const MAX_SHOWN_PATHS = 5;

export interface ShownText {
  /** Plain text for a text node. Hidden characters are in it as `\u{202E}`-style codes, a line break as `\n`. */
  text: string;
  /** Cut at the cap (the text ends with "…"). */
  cut: boolean;
  /** How many hidden or control characters were turned into visible codes. */
  hidden: number;
}

/**
 * Text of the peer made fit to show: a hidden, control, direction or look-alike-space character becomes a visible code (it
 * is not removed: the person must see that it was there), a line break and a tab become `\n` and `\t`, a lone surrogate
 * becomes a code, and the result is cut at `cap` UTF-16 units (an escape is never split, a pair is never split) and marked with "…".
 * It does not read more of the input than the cap needs. HTML, markdown and links are left as the same characters: the
 * screen draws text nodes. A backslash typed by the peer is shown as it is, so `\u{202E}` typed in a path looks like a code
 * it is not: that is a lookalike the person has to read, and the count of real ones is `hidden`.
 */
export function sanitizeShown(text: string, cap: number): ShownText {
  if (typeof text !== 'string') return { text: '', cut: false, hidden: 0 };
  if (!Number.isInteger(cap) || cap < 1)
    return { text: text === '' ? '' : '…', cut: text !== '', hidden: 0 };
  let out = '';
  let hidden = 0;
  let cut = false;
  for (const ch of text) {
    let piece: string;
    if (ch === '\n') piece = '\\n';
    else if (ch === '\t') piece = '\\t';
    else if (HIDDEN_CHAR.test(ch)) {
      piece = `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;
      hidden++;
    } else piece = ch;
    if (out.length + piece.length > cap) {
      cut = true;
      break;
    }
    out += piece;
  }
  return { text: cut ? out + '…' : out, cut, hidden };
}

// ---------- the whole explanation of a request ----------

export type WarningKey =
  | 'coding.warn.incomplete'
  | 'coding.warn.hidden'
  | 'coding.warn.non_ascii'
  | 'coding.warn.no_remember'
  | 'coding.warn.unreadable'
  | 'coding.warn.cut';

export interface ActionExplanation {
  tool: ToolExplanation;
  risk: RiskLevel;
  reasons: RiskReason[];
  /** Keys of the fixed warnings to show, in a fixed order; empty when there is nothing to warn about. */
  warnings: WarningKey[];
  /** The model's own description: shown in its own box, never instead of the sentence of the tool. */
  modelSummary: ShownText;
  paths: { items: ShownText[]; more: number };
  command?: ShownText;
  /** The Desktop left something out of what it shows (a path beyond the limit, or a field cut at the cap). */
  cutShort: boolean;
}

const EMPTY: ShownText = Object.freeze({ text: '', cut: false, hidden: 0 });

function unreadable(): ActionExplanation {
  return {
    tool: explainTool(''),
    risk: 'high',
    reasons: ['unreadable'],
    warnings: ['coding.warn.unreadable'],
    modelSummary: { ...EMPTY },
    paths: { items: [], more: 0 },
    cutShort: false,
  };
}

/**
 * The plain explanation of an `approval.request`, built only from fixed sentences (by tool), the risk (computed here), fixed
 * warnings, and the cleaned and capped fields. The request's own `reason` text is not read. Total: it never throws; a request
 * that cannot be read is high risk and shows nothing of itself.
 */
export function explainAction(req: ApprovalRequest): ActionExplanation {
  try {
    const d = riskDetail(req);
    if (d.reasons.includes('unreadable')) return unreadable();
    const sum = req.summary as unknown as Record<string, unknown>;
    const tool = explainTool(req.tool);

    const strings: string[] = [];
    const rawPaths = sum.paths;
    if (Array.isArray(rawPaths)) {
      for (let i = 0; i < rawPaths.length && i < 1000; i++) {
        const p: unknown = rawPaths[i];
        if (typeof p === 'string') strings.push(p);
      }
    }
    const items = strings.slice(0, MAX_SHOWN_PATHS).map((p) => sanitizeShown(p, MAX_SHOWN_CHARS));
    const more = strings.length - items.length;
    const modelSummary =
      typeof sum.summary === 'string' ? sanitizeShown(sum.summary, MAX_SHOWN_CHARS) : { ...EMPTY };
    const command =
      typeof sum.command === 'string' ? sanitizeShown(sum.command, MAX_SHOWN_CHARS) : undefined;
    const cutShort =
      more > 0 || modelSummary.cut || items.some((p) => p.cut) || (command?.cut ?? false);

    const has = (r: RiskReason) => d.reasons.includes(r);
    const warnings: WarningKey[] = [];
    if (has('incomplete')) warnings.push('coding.warn.incomplete');
    if (has('hazards') || has('hidden_chars')) warnings.push('coding.warn.hidden');
    if (has('non_ascii')) warnings.push('coding.warn.non_ascii');
    if (has('no_remember')) warnings.push('coding.warn.no_remember');
    if (cutShort) warnings.push('coding.warn.cut');

    const out: ActionExplanation = {
      tool,
      risk: d.level,
      reasons: d.reasons,
      warnings,
      modelSummary,
      paths: { items, more },
      cutShort,
    };
    if (command) out.command = command;
    return out;
  } catch {
    return unreadable();
  }
}

// ---------- errors, stops ----------

/** Every code `errorText` knows: the 12 of `turn.error`, the 10 of a send that failed, and the 5 of the plumbing. */
export const ERROR_CODES = Object.freeze([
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
  'node_missing',
  'start_failed',
  'closed',
  'refused',
  'unavailable',
] as const);
export type ErrorCode = (typeof ERROR_CODES)[number];

const ERROR_KEYS: Readonly<Record<ErrorCode, string>> = Object.freeze({
  stream_dropped: 'coding.error.stream_dropped',
  stream_idle: 'coding.error.stream_idle',
  stream_first_byte: 'coding.error.stream_first_byte',
  stream_invalid: 'coding.error.stream_invalid',
  stream_too_large: 'coding.error.stream_too_large',
  stream_incomplete: 'coding.error.stream_incomplete',
  stream_total_timeout: 'coding.error.stream_total_timeout',
  relay_http: 'coding.error.relay_http',
  relay_network: 'coding.error.relay_network',
  session_log: 'coding.error.session_log',
  hook_failed: 'coding.error.hook_failed',
  internal: 'coding.error.internal',
  connection_closed: 'coding.error.connection_closed',
  session_closed: 'coding.error.session_closed',
  no_answer: 'coding.error.no_answer',
  protocol_violation: 'coding.error.protocol_violation',
  too_fast: 'coding.error.too_fast',
  invalid_answer: 'coding.error.invalid_answer',
  send_refused: 'coding.error.send_refused',
  turn_in_progress: 'coding.error.turn_in_progress',
  send_invalid: 'coding.error.send_invalid',
  unexpected: 'coding.error.unexpected',
  node_missing: 'coding.error.node_missing',
  start_failed: 'coding.error.start_failed',
  closed: 'coding.error.closed',
  refused: 'coding.error.refused',
  unavailable: 'coding.error.unavailable',
});

/** The sentence for a code of a failed turn, a failed send, or the plumbing (never the server's own `message`). */
export function errorText(code: ErrorCode): string {
  return pick(ERROR_KEYS, code, 'coding.error.unexpected');
}

/** Said next to any error of a turn: an earlier step of the same turn may already have changed something. */
export const MAYBE_CHANGED_KEY = 'coding.error.maybe_changed';
/** Said next to an error: nothing is sent again by itself. */
export const NOT_RETRIED_KEY = 'coding.error.not_retried';

export const STOP_REASONS = Object.freeze([
  'complete',
  'max_tool_calls',
  'budget',
  'aborted',
  'error',
] as const);
export type StopReasonWord = (typeof STOP_REASONS)[number];
const STOP_KEYS: Readonly<Record<StopReasonWord, string>> = Object.freeze({
  complete: 'coding.stop.complete',
  max_tool_calls: 'coding.stop.max_tool_calls',
  budget: 'coding.stop.budget',
  aborted: 'coding.stop.aborted',
  error: 'coding.stop.error',
});
/** Why a turn ended. An unknown word reads as the error wording: it never reads as a finished answer. */
export function stopReasonText(word: StopReasonWord): string {
  return pick(STOP_KEYS, word, 'coding.stop.error');
}

export type DetailCodeWord =
  | 'output_limit'
  | 'content_filter'
  | 'tool_call_limit'
  | 'token_budget'
  | 'wall_clock'
  | 'log_broken'
  | 'checkpoint_failed'
  | 'context_full';
const DETAIL_KEYS: Readonly<Record<DetailCodeWord, string>> = Object.freeze({
  output_limit: 'coding.detail.output_limit',
  content_filter: 'coding.detail.content_filter',
  tool_call_limit: 'coding.detail.tool_call_limit',
  token_budget: 'coding.detail.token_budget',
  wall_clock: 'coding.detail.wall_clock',
  log_broken: 'coding.detail.log_broken',
  checkpoint_failed: 'coding.detail.checkpoint_failed',
  context_full: 'coding.detail.context_full',
});
/** The finer reason a turn stopped early. */
export function detailCodeText(word: DetailCodeWord): string {
  return pick(DETAIL_KEYS, word, 'coding.detail.other');
}

// ---------- undo ----------

export type UndoHeadlineWord =
  'undone' | 'partly_undone' | 'nothing_to_undo' | 'turn_running' | 'disabled' | 'unreadable';
const HEADLINE_KEYS: Readonly<Record<UndoHeadlineWord, string>> = Object.freeze({
  undone: 'coding.undo.headline.undone',
  partly_undone: 'coding.undo.headline.partly_undone',
  nothing_to_undo: 'coding.undo.headline.nothing_to_undo',
  turn_running: 'coding.undo.headline.turn_running',
  disabled: 'coding.undo.headline.disabled',
  unreadable: 'coding.undo.headline.unreadable',
});
export function undoHeadlineText(word: UndoHeadlineWord): string {
  return pick(HEADLINE_KEYS, word, 'coding.undo.headline.unreadable');
}

export type UndoConflictWord =
  | 'modified_after'
  | 'missing'
  | 'unsafe_path'
  | 'needs_confirmation'
  | 'backup_unusable'
  | 'io_error';
const CONFLICT_KEYS: Readonly<Record<UndoConflictWord, string>> = Object.freeze({
  modified_after: 'coding.undo.conflict.modified_after',
  missing: 'coding.undo.conflict.missing',
  unsafe_path: 'coding.undo.conflict.unsafe_path',
  needs_confirmation: 'coding.undo.conflict.needs_confirmation',
  backup_unusable: 'coding.undo.conflict.backup_unusable',
  io_error: 'coding.undo.conflict.io_error',
});
/** Why one file could not be put back (the six reasons of the protocol). */
export function undoConflictText(word: UndoConflictWord): string {
  return pick(CONFLICT_KEYS, word, 'coding.undo.conflict.unknown');
}

export type OutsideStatusWord = 'restored' | 'removed' | 'unchanged' | 'left';
const OUTSIDE_KEYS: Readonly<Record<OutsideStatusWord, string>> = Object.freeze({
  restored: 'coding.undo.outside.restored',
  removed: 'coding.undo.outside.removed',
  unchanged: 'coding.undo.outside.unchanged',
  left: 'coding.undo.outside.left',
});
/** What happened to a file outside the chosen folder. */
export function outsideStatusText(word: OutsideStatusWord): string {
  return pick(OUTSIDE_KEYS, word, 'coding.undo.outside.unknown');
}

export type PathFlagWord =
  | 'outside_workspace'
  | 'git_internal'
  | 'dotenv'
  | 'symlink_escape'
  | 'exec_config'
  | 'shell_startup';
const FLAG_KEYS: Readonly<Record<PathFlagWord, string>> = Object.freeze({
  outside_workspace: 'coding.undo.flag.outside_workspace',
  git_internal: 'coding.undo.flag.git_internal',
  dotenv: 'coding.undo.flag.dotenv',
  symlink_escape: 'coding.undo.flag.symlink_escape',
  exec_config: 'coding.undo.flag.exec_config',
  shell_startup: 'coding.undo.flag.shell_startup',
});
/** Why a file needs a go-ahead before it is touched. */
export function pathFlagText(word: PathFlagWord): string {
  return pick(FLAG_KEYS, word, 'coding.undo.flag.unknown');
}

/** The fixed lines of an undo report. */
export const UNDO_KEYS = Object.freeze({
  shellRan: 'coding.undo.shell_ran',
  truncated: 'coding.undo.truncated',
  notFull: 'coding.undo.not_full',
  button: 'coding.undo.button',
  confirmOne: 'coding.undo.confirm_one',
  forceOne: 'coding.undo.force_one',
});

// ---------- the folder, the modes, the approval card, the announcer ----------

export type TrustWord = 'none' | 'trusted' | 'untrusted';
const TRUST_KEYS: Readonly<Record<TrustWord, string>> = Object.freeze({
  none: 'coding.notice.trust_none',
  trusted: 'coding.notice.trust_trusted',
  untrusted: 'coding.notice.trust_untrusted',
});
/** What the folder's settings files are doing. An unknown state reads as "not read". */
export function trustText(word: TrustWord): string {
  return pick(TRUST_KEYS, word, 'coding.notice.trust_untrusted');
}

/** Fixed sentences for the folder and the display. A `session.warning` text is never shown: this one stands in for it. */
export const NOTICE_KEYS = Object.freeze({
  notGit: 'coding.notice.not_git',
  warning: 'coding.notice.warning',
  displayGap: 'coding.notice.display_gap',
});

/** The two screens of the start: the Node.js gate and the empty state. */
export const GATE_KEYS = Object.freeze({
  nodeTitle: 'coding.gate.node_title',
  nodeBody: 'coding.gate.node_body',
  pick: 'coding.gate.pick',
  empty: 'coding.gate.empty',
  refused: 'coding.gate.refused',
});

export type ModeWord = 'suggest' | 'auto-edit';
const MODE_KEYS: Readonly<Record<ModeWord, string>> = Object.freeze({
  suggest: 'coding.mode.suggest',
  'auto-edit': 'coding.mode.auto_edit',
});
const MODE_NOTES: Readonly<Record<ModeWord, string>> = Object.freeze({
  suggest: 'coding.mode.suggest_note',
  'auto-edit': 'coding.mode.auto_edit_note',
});
/** The name of a mode the screen offers; `full-auto` and anything else is "a mode this screen cannot select". */
export function modeKey(mode: ModeWord): string {
  return pick(MODE_KEYS, mode, 'coding.mode.unsupported');
}
export function modeNoteKey(mode: ModeWord): string {
  return pick(MODE_NOTES, mode, 'coding.mode.unsupported');
}
/** Said in the dialog before the edit mode is switched on. */
export const AUTO_EDIT_CONFIRM_KEY = 'coding.mode.auto_edit_confirm';

/** The approval card's fixed words. */
export const APPROVAL_KEYS = Object.freeze({
  title: 'coding.approval.title',
  allow: 'coding.approval.allow',
  reject: 'coding.approval.reject',
  always: 'coding.approval.always',
  alwaysConfirmCommand: 'coding.approval.always_confirm_command',
  alwaysConfirmFile: 'coding.approval.always_confirm_file',
  alwaysYes: 'coding.approval.always_yes',
  alwaysNo: 'coding.approval.always_no',
  timeLeft: 'coding.approval.time_left',
  cancelled: 'coding.approval.cancelled',
  defaultNote: 'coding.approval.default_note',
  modelSays: 'coding.approval.model_says',
});

/** What the single announcer says: short fixed phrases, never a tool's output or a model's words. */
export const ANNOUNCEMENTS = Object.freeze([
  'approval_asked',
  'approval_cancelled',
  'turn_started',
  'turn_complete',
  'turn_stopped',
  'turn_unknown',
  'turn_failed',
  'undo_done',
  'undo_partial',
] as const);
export type AnnouncementWord = (typeof ANNOUNCEMENTS)[number];
const ANNOUNCE_KEYS: Readonly<Record<AnnouncementWord, string>> = Object.freeze({
  approval_asked: 'coding.announce.approval_asked',
  approval_cancelled: 'coding.announce.approval_cancelled',
  turn_started: 'coding.announce.turn_started',
  turn_complete: 'coding.announce.turn_complete',
  turn_stopped: 'coding.announce.turn_stopped',
  turn_unknown: 'coding.announce.turn_unknown',
  turn_failed: 'coding.announce.turn_failed',
  undo_done: 'coding.announce.undo_done',
  undo_partial: 'coding.announce.undo_partial',
});
export function announcementKey(word: AnnouncementWord): string {
  return pick(ANNOUNCE_KEYS, word, 'coding.announce.generic');
}
