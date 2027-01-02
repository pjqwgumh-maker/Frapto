// SPDX-License-Identifier: Apache-2.0
//
// The state of the coding screen's session, as a pure reducer: no clock, no randomness, no I/O, and no input that
// can make it throw. It follows the principles of the 4a chat turn (../chat/turn.ts) and is not coupled to it:
//
//  - a turn that ended stays ended: a late event, a second `turn.completed` or a late error cannot turn an aborted or
//    unknown turn into a complete one (the order in which a stream, a stop button and a dropped connection deliver
//    their news must not change the answer);
//  - what goes into the state is a CODE from a closed list, a number, or text that is capped. Peer text that is not
//    the model's words or the action's own fields (`turn.error.message`, `turn.retrying.reason`, `session.warning`
//    text, a compaction failure's sentence ...) is never kept, so nothing can echo it later;
//  - every accumulated text has a cap (the answer, a tool's summary, command, diff and preview, the transcript, the
//    lists), and the turns and tools kept are bounded too, so an endless or hostile server cannot grow the state;
//  - stopped, failed and unknown are different: `aborted` is what a person asked for, `error` is a failure whose
//    outcome is known, `unknown` is a turn that may have changed files or run a command and is never shown as done;
//  - approvals: the only way to `approved` is the server's own `approval.resolved`. Nothing here decides, offers or
//    remembers an approval; a pending one ends as `cancelled` when the turn or the session ends. A cancelled approval
//    is never turned into an approved one by a later event.
//
// The texts of the answer, of an action and of a tool's output were made display-safe by the server (escaped,
// redacted, capped) and are kept as they are: a second pass would escape them twice (plan D13). They are shown as
// text nodes only. The previews of the listed sessions go through the display path here (plan D9).
import { createDisplay, createRedactor } from '@frapto/agent-core/browser';
import type { ProtocolError, SessionEvent, TranscriptItem } from '@frapto/app-server-client';
import {
  MAX_ACTION_COMMAND_CHARS,
  MAX_ACTION_DIFF_CHARS,
  MAX_ACTION_PATH_CHARS,
  MAX_ACTION_PATHS,
  MAX_ACTION_SUMMARY_CHARS,
  MAX_ID_LENGTH,
  MAX_LISTED_SESSIONS,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_PENDING_SERVER_REQUESTS,
  MAX_PREVIEW_CHARS,
  MAX_SESSION_PREVIEW_CHARS,
  MAX_TOOL_NAME_CHARS,
  MAX_TRANSCRIPT_ITEMS,
  MAX_TRANSCRIPT_ITEM_CHARS,
} from '@frapto/app-server-protocol';

// ---------- limits of the state itself ----------

/** One answer (all its model calls together) is at most this many characters; more is cut and marked. */
export const MAX_TURN_TEXT_CHARS = MAX_MESSAGE_TEXT_CHARS;
/** Tool calls kept for one turn; later ones are counted in `toolsDropped` and not kept. */
export const MAX_TOOLS_PER_TURN = 200;
/** Characters of commands and diffs kept for one turn, over all its tools; after that they are left out (`clipped`). */
export const MAX_TURN_DETAIL_CHARS = 1_000_000;
/** Turns of one session kept on the screen; the oldest ended ones go first, a running one never. */
export const MAX_TURNS_KEPT = 100;
/** Notices (fixed-sentence keys) of one session. */
export const MAX_NOTICES = 8;

// ---------- the model ----------

export type TurnStatus = 'running' | 'complete' | 'aborted' | 'error' | 'unknown';

/** `turn.error` codes of protocol v1, plus the ways a send or a connection can fail on this side. All fixed words. */
export type TurnErrorCode =
  | 'stream_dropped'
  | 'stream_idle'
  | 'stream_first_byte'
  | 'stream_invalid'
  | 'stream_too_large'
  | 'stream_incomplete'
  | 'stream_total_timeout'
  | 'relay_http'
  | 'relay_network'
  | 'session_log'
  | 'hook_failed'
  | 'internal'
  | SendFailureCode;

/** Why a send (or the following of a turn) failed on this side. */
export type SendFailureCode =
  | 'connection_closed'
  | 'session_closed'
  | 'no_answer'
  | 'protocol_violation'
  | 'too_fast'
  | 'invalid_answer'
  | 'send_refused'
  | 'turn_in_progress'
  | 'send_invalid'
  | 'unexpected';

const TURN_ERROR_CODES: ReadonlySet<string> = new Set([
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
]);

export type StopReason = 'complete' | 'max_tool_calls' | 'budget' | 'aborted' | 'error';
export type DetailCode =
  | 'output_limit'
  | 'content_filter'
  | 'tool_call_limit'
  | 'token_budget'
  | 'wall_clock'
  | 'log_broken'
  | 'checkpoint_failed'
  | 'context_full';

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'denied';
/** `proposed`: the call was proposed and no result came; `completed`: its result came; `unknown`: the turn ended without one. */
export type ToolPhase = 'proposed' | 'completed' | 'unknown';

export interface ActionView {
  summary: string;
  paths: readonly string[];
  command?: string;
  diff?: string;
  previewIncomplete: boolean;
  /** A command or diff was left out to keep the turn within its budget. */
  clipped: boolean;
}

export interface ToolView {
  toolCallId: string;
  tool: string;
  summary: ActionView;
  phase: ToolPhase;
  approval?: ApprovalState;
  approvalId?: string;
  /** The server said `approve_always` for it (only possible when it could be remembered). */
  always?: boolean;
  isError?: boolean;
  preview?: string;
}

export interface TurnView {
  /** What the screen gave this send; the turn of the answer on screen is the one with `send.sendId`. */
  sendId: string;
  /** The turn number once the server said it. */
  number: number | undefined;
  status: TurnStatus;
  /** The answer so far (display-safe as the server made it, capped). */
  text: string;
  /** Where the model call in progress began in `text` (undefined: none is in progress). */
  callStart: number | undefined;
  /** The answer was cut at the cap. */
  truncated: boolean;
  tools: readonly ToolView[];
  /** Tool calls after the cap that were not kept. */
  toolsDropped: number;
  error?: TurnErrorCode;
  /** The turn may have changed files, run a command or been billed and nothing here can say. */
  outcomeUnknown: boolean;
  stopReason?: StopReason;
  detailCode?: DetailCode;
  /** The person asked to stop; the server's `turn.completed` is what ends it. */
  stopping: boolean;
  /** The screen may have missed something of this turn (a notification was dropped or did not fit the protocol). */
  incomplete: boolean;
  /** Approvals asked before their tool call was seen (bounded by what the client allows at once). */
  asks: readonly { toolCallId: string; approvalId: string }[];
  /** Characters of commands and diffs kept (the budget). */
  detailChars: number;
}

export type SendState =
  { phase: 'idle'; sendId: string | undefined } | { phase: 'active'; sendId: string };

export type NoticeKey = 'warning' | 'display_gap';
export type CloseReason =
  | 'closed'
  | 'shutdown'
  | 'disconnected'
  | 'log_broken'
  | 'internal_error'
  | 'protocol_violation'
  | 'connection_lost';

export interface TranscriptView {
  kind: 'user' | 'assistant' | 'tool' | 'summary';
  text: string;
  tool?: string;
  isError?: boolean;
}

export interface SessionRef {
  id: string;
  createdAt: string;
  /** Went through the display path. */
  preview: string;
}

export interface CurrentView {
  sessionId: string;
  turns: readonly TurnView[];
  send: SendState;
  transcript: readonly TranscriptView[];
  notices: readonly NoticeKey[];
  closed: CloseReason | undefined;
}

export interface CodingState {
  /** The folder the person chose (the only one a session may be opened in). */
  workspace: string | undefined;
  sessions: readonly SessionRef[];
  current: CurrentView | undefined;
}

export const INITIAL_STATE: CodingState = Object.freeze({
  workspace: undefined,
  sessions: Object.freeze([]) as readonly SessionRef[],
  current: undefined,
});

// ---------- the events ----------

export type CodingEvent =
  | { type: 'workspace'; path: string | undefined }
  /** The session on screen is left (another one is being opened): nothing of it stays. */
  | { type: 'leave' }
  | {
      type: 'sessions';
      sessions: readonly { id: string; createdAt: string; preview: string }[];
    }
  | {
      type: 'opened';
      sessionId: string;
      transcript?: readonly TranscriptItem[];
      /** `warnings` of the start result: only that there were some is kept. */
      hadWarnings?: boolean;
    }
  /** The person pressed send: the answer on screen is no longer the last one, at once. */
  | { type: 'send'; sendId: string }
  /** The send did not go out (left the screen, refused before anything was written): its turn is taken away again. */
  | { type: 'sendCancelled'; sendId: string }
  /** The request or the following of the turn failed on this side. `unknown`: it may have had an effect. */
  | { type: 'sendFailed'; sendId: string; code: SendFailureCode; unknown: boolean }
  | { type: 'stopRequested'; sendId: string }
  /** A notification of a session. `sendId` names the turn it was read from (turn-level notifications need it). */
  | { type: 'notify'; sessionId: string; sendId?: string; event: SessionEvent }
  | {
      type: 'approvalAsked';
      sessionId: string;
      turn: number;
      toolCallId: string;
      approvalId: string;
    }
  | { type: 'approvalCancelled'; sessionId: string; approvalId: string }
  | { type: 'protocolError'; error: ProtocolError }
  | { type: 'connectionLost' };

// ---------- helpers ----------

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `s` cut to at most `max` UTF-16 units, never between the two halves of a pair. Not a string: ''. */
function cut(s: unknown, max: number): string {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

const ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const idOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length >= 1 && v.length <= MAX_ID_LENGTH && ID_PATTERN.test(v)
    ? v
    : undefined;
const turnNo = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 ? v : undefined;

/** Fixed-sentence keys of the enums the protocol defines; anything else is not kept. */
const STOP_REASONS: ReadonlySet<string> = new Set([
  'complete',
  'max_tool_calls',
  'budget',
  'aborted',
  'error',
]);
const DETAIL_CODES: ReadonlySet<string> = new Set([
  'output_limit',
  'content_filter',
  'tool_call_limit',
  'token_budget',
  'wall_clock',
  'log_broken',
  'checkpoint_failed',
  'context_full',
]);
const CLOSE_REASONS: ReadonlySet<string> = new Set([
  'closed',
  'shutdown',
  'disconnected',
  'log_broken',
  'internal_error',
]);

const DISPLAY = createDisplay(createRedactor([]));
const SESSION_ID_PATTERN = /^s_[a-z2-7]{16}$/;
const CREATED_AT_PATTERN = /^[0-9TZ:.-]{20,30}$/;

const isRunning = (t: TurnView): boolean => t.status === 'running';

// ---------- a turn ----------

function newTurn(sendId: string): TurnView {
  return {
    sendId,
    number: undefined,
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
  };
}

/** Ends a turn: no approval stays pending, no tool stays "proposed", and the status is the first one given. */
function end(
  t: TurnView,
  status: Exclude<TurnStatus, 'running'>,
  patch: Partial<TurnView> = {},
): TurnView {
  if (!isRunning(t)) return t;
  return {
    ...t,
    ...patch,
    status,
    callStart: undefined,
    asks: [],
    tools: t.tools.map(closeTool),
  };
}

function closeTool(tool: ToolView): ToolView {
  const approval = tool.approval === 'pending' ? 'cancelled' : tool.approval;
  const phase = tool.phase === 'proposed' ? 'unknown' : tool.phase;
  if (approval === tool.approval && phase === tool.phase) return tool;
  return { ...tool, ...(approval !== undefined ? { approval } : {}), phase };
}

/** The turn is over with an outcome nobody can know. */
const endUnknown = (t: TurnView, code: TurnErrorCode): TurnView =>
  end(t, 'unknown', { error: code, outcomeUnknown: true });

function appendText(t: TurnView, chunk: string): TurnView {
  if (chunk === '' || t.truncated) return t;
  const begin = t.callStart === undefined;
  const sep = begin && t.text !== '' ? '\n\n' : '';
  const room = MAX_TURN_TEXT_CHARS - t.text.length - sep.length;
  if (room <= 0) return { ...t, truncated: true };
  const piece = cut(chunk, room);
  return {
    ...t,
    text: t.text + sep + piece,
    callStart: begin ? t.text.length : t.callStart,
    truncated: piece.length < chunk.length,
  };
}

function completeMessage(t: TurnView, full: string, truncated: boolean): TurnView {
  const start = t.callStart ?? t.text.length;
  const head = t.text.slice(0, start);
  const sep = head !== '' && full !== '' ? '\n\n' : '';
  const room = MAX_TURN_TEXT_CHARS - head.length - sep.length;
  const piece = cut(full, Math.max(room, 0));
  return {
    ...t,
    text: head + (piece === '' ? '' : sep + piece),
    callStart: undefined,
    truncated: t.truncated || truncated || piece.length < full.length,
  };
}

function actionOf(raw: unknown, budget: number): { view: ActionView; used: number } {
  const o = isObj(raw) ? raw : {};
  const paths: string[] = [];
  if (Array.isArray(o['paths'])) {
    for (const p of o['paths'].slice(0, MAX_ACTION_PATHS)) {
      if (typeof p === 'string') paths.push(cut(p, MAX_ACTION_PATH_CHARS));
    }
  }
  const command =
    typeof o['command'] === 'string' ? cut(o['command'], MAX_ACTION_COMMAND_CHARS) : undefined;
  const diff = typeof o['diff'] === 'string' ? cut(o['diff'], MAX_ACTION_DIFF_CHARS) : undefined;
  const wanted = (command?.length ?? 0) + (diff?.length ?? 0);
  const fits = wanted <= budget;
  return {
    view: {
      summary: cut(o['summary'], MAX_ACTION_SUMMARY_CHARS),
      paths,
      ...(fits && command !== undefined ? { command } : {}),
      ...(fits && diff !== undefined ? { diff } : {}),
      previewIncomplete: o['previewIncomplete'] === true || !fits,
      clipped: !fits && wanted > 0,
    },
    used: fits ? wanted : 0,
  };
}

function addTool(t: TurnView, p: Obj): TurnView {
  const toolCallId = idOf(p['toolCallId']);
  if (toolCallId === undefined || t.tools.some((x) => x.toolCallId === toolCallId)) return t;
  if (t.tools.length >= MAX_TOOLS_PER_TURN) return { ...t, toolsDropped: t.toolsDropped + 1 };
  const { view, used } = actionOf(p['summary'], MAX_TURN_DETAIL_CHARS - t.detailChars);
  let tool: ToolView = {
    toolCallId,
    tool: cut(p['tool'], MAX_TOOL_NAME_CHARS),
    summary: view,
    phase: 'proposed',
  };
  // an approval that was asked before this call was seen
  const ask = t.asks.find((a) => a.toolCallId === toolCallId);
  if (ask !== undefined) tool = { ...tool, approval: 'pending', approvalId: ask.approvalId };
  return {
    ...t,
    tools: [...t.tools, tool],
    asks: ask === undefined ? t.asks : t.asks.filter((a) => a !== ask),
    detailChars: t.detailChars + used,
  };
}

function mapTool(t: TurnView, toolCallId: unknown, f: (x: ToolView) => ToolView): TurnView {
  const id = idOf(toolCallId);
  if (id === undefined) return t;
  const i = t.tools.findIndex((x) => x.toolCallId === id);
  if (i < 0) return t;
  const next = f(t.tools[i]!);
  if (next === t.tools[i]) return t;
  return { ...t, tools: t.tools.map((x, j) => (j === i ? next : x)) };
}

/** What the server decided (`approval.resolved`) as a state. Only a pending or unseen approval can change. */
function resolveTool(x: ToolView, decision: unknown, approvalId: unknown): ToolView {
  if (x.approval !== undefined && x.approval !== 'pending') return x; // final: never turned around
  const id = idOf(approvalId);
  if (id !== undefined && x.approvalId !== undefined && id !== x.approvalId) return x;
  if (decision === 'approve' || decision === 'approve_always') {
    return {
      ...x,
      approval: 'approved',
      ...(decision === 'approve_always' ? { always: true } : {}),
    };
  }
  if (decision === 'reject') return { ...x, approval: 'rejected' };
  if (decision === 'denied') return { ...x, approval: 'denied' };
  return x;
}

function completeTool(x: ToolView, p: Obj): ToolView {
  return {
    ...x,
    phase: 'completed',
    // a finished call has nothing left to decide
    ...(x.approval === 'pending' ? { approval: 'cancelled' as const } : {}),
    isError: p['isError'] === true,
    preview: cut(p['preview'], MAX_PREVIEW_CHARS),
  };
}

/** One notification applied to the turn it belongs to. Turn-level notifications only. */
function turnEvent(t: TurnView, ev: SessionEvent): TurnView {
  if (!isRunning(t)) return t; // an ended turn stays ended
  const p: Obj = isObj(ev.params) ? (ev.params as Obj) : {};
  const n = turnNo(p['turn']);
  if (n !== undefined) {
    if (t.number !== undefined && t.number !== n) return t; // another turn's notification
    if (t.number === undefined) t = { ...t, number: n };
  }
  switch (ev.method) {
    case 'turn.started':
      return t;
    case 'message.delta':
      return appendText(t, cut(p['text'], MAX_TURN_TEXT_CHARS));
    case 'message.completed':
      return completeMessage(t, cut(p['text'], MAX_TURN_TEXT_CHARS), p['truncated'] === true);
    case 'turn.retrying':
      // the model call is made once more: what it had shown since it began is dropped
      return t.callStart === undefined
        ? t
        : { ...t, text: t.text.slice(0, t.callStart), callStart: undefined };
    case 'tool.proposed':
      return addTool(t, p);
    case 'approval.resolved':
      return mapTool(t, p['toolCallId'], (x) => resolveTool(x, p['decision'], p['approvalId']));
    case 'tool.completed':
      return mapTool(t, p['toolCallId'], (x) => (x.phase === 'completed' ? x : completeTool(x, p)));
    case 'turn.error': {
      const code =
        typeof p['code'] === 'string' && TURN_ERROR_CODES.has(p['code']) ? p['code'] : 'internal';
      const unknown = p['outcomeUnknown'] === true;
      return end(t, unknown ? 'unknown' : 'error', {
        error: code as TurnErrorCode,
        outcomeUnknown: unknown,
      });
    }
    case 'turn.completed': {
      const reason =
        typeof p['stopReason'] === 'string' && STOP_REASONS.has(p['stopReason'])
          ? (p['stopReason'] as StopReason)
          : undefined;
      const detail =
        typeof p['detailCode'] === 'string' && DETAIL_CODES.has(p['detailCode'])
          ? (p['detailCode'] as DetailCode)
          : undefined;
      const patch: Partial<TurnView> = {
        ...(reason !== undefined ? { stopReason: reason } : {}),
        ...(detail !== undefined ? { detailCode: detail } : {}),
      };
      if (reason === 'aborted') return end(t, 'aborted', patch);
      if (reason === 'error') return end(t, 'error', { ...patch, error: 'internal' });
      // a reason this side does not know ends the turn without calling it complete
      if (reason === undefined) return end(t, 'unknown', { ...patch, outcomeUnknown: true });
      // A turn that lost frames (a seq gap) may have lost its own error or a tool's result: whatever the server then says about
      // its end, "complete" is not something this side can know (plan D16; the session itself stays open).
      if (t.incomplete) {
        return end(t, 'unknown', { ...patch, outcomeUnknown: true });
      }
      return end(t, 'complete', patch);
    }
    // not part of a turn's answer: the reducer reads nothing of them
    case 'relay.meta':
    case 'approval.cancelled':
    case 'compaction.started':
    case 'compaction.completed':
    case 'compaction.failed':
    case 'mcp.status':
    case 'session.warning':
    case 'session.closed':
      return t;
    default: {
      const unreachable: never = ev;
      void unreachable;
      return t; // a name this side does not know: nothing changes
    }
  }
}

// ---------- the session ----------

function withCurrent(s: CodingState, f: (c: CurrentView) => CurrentView): CodingState {
  if (s.current === undefined) return s;
  const next = f(s.current);
  return next === s.current ? s : { ...s, current: next };
}

/** Replaces one turn and, if it ended and it is the one being waited for, lets the next send begin. */
function withTurn(c: CurrentView, sendId: string, f: (t: TurnView) => TurnView): CurrentView {
  const i = c.turns.findIndex((t) => t.sendId === sendId);
  if (i < 0) return c;
  const was = c.turns[i]!;
  const now = f(was);
  if (now === was) return c;
  const turns = c.turns.map((t, j) => (j === i ? now : t));
  const over = c.send.phase === 'active' && c.send.sendId === sendId && !isRunning(now);
  return { ...c, turns, send: over ? { phase: 'idle', sendId } : c.send };
}

function addNotice(c: CurrentView, key: NoticeKey): CurrentView {
  if (c.notices.includes(key) || c.notices.length >= MAX_NOTICES) return c;
  return { ...c, notices: [...c.notices, key] };
}

/** The session is over: the running turn ends as unknown, nothing stays pending. */
function closeSession(c: CurrentView, reason: CloseReason): CurrentView {
  if (c.closed !== undefined) return c;
  const running = c.turns.find(isRunning);
  const code: TurnErrorCode = reason === 'closed' ? 'session_closed' : 'connection_closed';
  const base: CurrentView = { ...c, closed: reason };
  return running === undefined ? base : withTurn(base, running.sendId, (t) => endUnknown(t, code));
}

function transcriptOf(items: readonly TranscriptItem[] | undefined): TranscriptView[] {
  const out: TranscriptView[] = [];
  for (const raw of (Array.isArray(items) ? items : []).slice(0, MAX_TRANSCRIPT_ITEMS)) {
    if (!isObj(raw)) continue;
    const kind = raw['kind'];
    if (kind !== 'user' && kind !== 'assistant' && kind !== 'tool' && kind !== 'summary') continue;
    out.push({
      kind,
      text: cut(raw['text'], MAX_TRANSCRIPT_ITEM_CHARS),
      ...(kind === 'tool'
        ? { tool: cut(raw['tool'], MAX_TOOL_NAME_CHARS), isError: raw['isError'] === true }
        : {}),
    });
  }
  return out;
}

function refOf(raw: unknown): SessionRef | undefined {
  if (!isObj(raw) || typeof raw['id'] !== 'string' || !SESSION_ID_PATTERN.test(raw['id'])) {
    return undefined;
  }
  const at = raw['createdAt'];
  return {
    id: raw['id'],
    createdAt: typeof at === 'string' && CREATED_AT_PATTERN.test(at) ? at : '',
    preview: cut(
      DISPLAY.render(cut(raw['preview'], MAX_SESSION_PREVIEW_CHARS)),
      MAX_SESSION_PREVIEW_CHARS,
    ),
  };
}

function keepRecent(turns: readonly TurnView[]): readonly TurnView[] {
  if (turns.length <= MAX_TURNS_KEPT) return turns;
  let drop = turns.length - MAX_TURNS_KEPT;
  return turns.filter((t) => {
    if (drop > 0 && !isRunning(t)) {
      drop--;
      return false;
    }
    return true;
  });
}

function notify(s: CodingState, e: Extract<CodingEvent, { type: 'notify' }>): CodingState {
  return withCurrent(s, (c) => {
    if (c.sessionId !== e.sessionId || !isObj(e.event)) return c;
    const ev = e.event;
    const p: Obj = isObj(ev.params) ? (ev.params as Obj) : {};
    // the notification must be of this session (the client keeps them apart; this is the second check)
    if (p['sessionId'] !== undefined && p['sessionId'] !== c.sessionId) return c;
    switch (ev.method) {
      case 'session.warning':
        // the words of a warning are the CLI's and are not kept: a fixed sentence stands for it
        return addNotice(c, 'warning');
      case 'session.closed':
        return closeSession(
          c,
          CLOSE_REASONS.has(String(p['reason'])) ? (p['reason'] as CloseReason) : 'closed',
        );
      case 'mcp.status':
      case 'relay.meta':
      case 'approval.cancelled':
      case 'compaction.started':
      case 'compaction.completed':
      case 'compaction.failed':
        return c;
      default: {
        // turn-level: only with the turn it was read from
        if (e.sendId === undefined) return c;
        return withTurn(c, e.sendId, (t) => turnEvent(t, ev));
      }
    }
  });
}

export function reduce(state: CodingState, event: CodingEvent): CodingState {
  // a caller that hands over something that is not an event changes nothing
  if (!isObj(event)) return state;
  switch (event.type) {
    case 'workspace':
      // another folder is another workspace: what was open in the old one is gone
      return state.workspace === event.path
        ? state
        : { workspace: event.path, sessions: [], current: undefined };
    case 'leave':
      return state.current === undefined ? state : { ...state, current: undefined };
    case 'sessions': {
      const list: SessionRef[] = [];
      for (const raw of (Array.isArray(event.sessions) ? event.sessions : []).slice(
        0,
        MAX_LISTED_SESSIONS,
      )) {
        const ref = refOf(raw);
        if (ref !== undefined) list.push(ref);
      }
      return { ...state, sessions: list };
    }
    case 'opened':
      if (!SESSION_ID_PATTERN.test(String(event.sessionId))) return state;
      return {
        ...state,
        current: {
          sessionId: event.sessionId,
          turns: [],
          send: { phase: 'idle', sendId: undefined },
          transcript: transcriptOf(event.transcript),
          notices: event.hadWarnings === true ? ['warning'] : [],
          closed: undefined,
        },
      };
    case 'send':
      return withCurrent(state, (c) => {
        const id = event.sendId;
        if (typeof id !== 'string' || id === '' || c.closed !== undefined) return c;
        if (c.send.phase !== 'idle' || c.turns.some((t) => t.sendId === id)) return c;
        return {
          ...c,
          // the answer on screen is the new one from this moment: the last one's end is history
          send: { phase: 'active', sendId: id },
          turns: keepRecent([...c.turns, newTurn(id)]),
        };
      });
    case 'sendCancelled':
      return withCurrent(state, (c) => {
        const t = c.turns.find((x) => x.sendId === event.sendId);
        // only a turn the server has not said a word about can be taken back
        if (t === undefined || t.number !== undefined || !isRunning(t)) return c;
        const wasActive = c.send.phase === 'active' && c.send.sendId === event.sendId;
        return {
          ...c,
          turns: c.turns.filter((x) => x !== t),
          send: wasActive ? { phase: 'idle', sendId: undefined } : c.send,
        };
      });
    case 'sendFailed':
      return withCurrent(state, (c) =>
        withTurn(c, event.sendId, (t) =>
          event.unknown
            ? endUnknown(t, event.code)
            : end(t, 'error', { error: event.code, outcomeUnknown: false }),
        ),
      );
    case 'stopRequested':
      return withCurrent(state, (c) =>
        withTurn(c, event.sendId, (t) =>
          isRunning(t) && !t.stopping ? { ...t, stopping: true } : t,
        ),
      );
    case 'notify':
      return notify(state, event);
    case 'approvalAsked':
      return withCurrent(state, (c) => {
        if (c.sessionId !== event.sessionId) return c;
        const toolCallId = idOf(event.toolCallId);
        const approvalId = idOf(event.approvalId);
        if (toolCallId === undefined || approvalId === undefined) return c;
        const run = c.turns.find(
          (t) => isRunning(t) && (t.number === undefined || t.number === event.turn),
        );
        if (run === undefined) return c;
        return withTurn(c, run.sendId, (t) => {
          const known = t.tools.find((x) => x.toolCallId === toolCallId);
          if (known === undefined) {
            if (
              t.asks.length >= MAX_PENDING_SERVER_REQUESTS ||
              t.asks.some((a) => a.approvalId === approvalId)
            )
              return t;
            return { ...t, asks: [...t.asks, { toolCallId, approvalId }] };
          }
          // an answer that was given (or cancelled) is final; a duplicate changes nothing
          if (known.approval !== undefined) return t;
          return mapTool(t, toolCallId, (x) => ({ ...x, approval: 'pending', approvalId }));
        });
      });
    case 'approvalCancelled':
      return withCurrent(state, (c) => {
        if (c.sessionId !== event.sessionId) return c;
        const approvalId = idOf(event.approvalId);
        if (approvalId === undefined) return c;
        let next = c;
        for (const t of c.turns) {
          const hit = t.tools.some((x) => x.approvalId === approvalId && x.approval === 'pending');
          const early = t.asks.some((a) => a.approvalId === approvalId);
          if (!hit && !early) continue;
          next = withTurn(next, t.sendId, (u) => ({
            ...u,
            asks: u.asks.filter((a) => a.approvalId !== approvalId),
            tools: u.tools.map((x) =>
              x.approvalId === approvalId && x.approval === 'pending'
                ? { ...x, approval: 'cancelled' as const }
                : x,
            ),
          }));
        }
        return next;
      });
    case 'protocolError':
      return withCurrent(state, (c) => protocolError(c, event.error));
    case 'connectionLost':
      return withCurrent(state, (c) => closeSession(c, 'connection_lost'));
    default: {
      const unreachable: never = event;
      void unreachable;
      return state;
    }
  }
}

/**
 * What the client noticed about the server. A session that goes back in `seq` was ended by the client: the
 * running turn is unknown. A gap, or a notification that did not fit, may be benign (the client skips a name it does
 * not know without counting its `seq`, so the next notification shows ONE gap) or a lost notification: the turn is
 * marked as possibly incomplete and the screen says so with a fixed sentence. It is not closed for it (the real client
 * reports one such gap for every notification name it skips), but it can never END as complete: `turn.completed` ends it
 * `unknown` (D16; a stop the person asked for and an error the server reported keep their own word).
 */
function protocolError(c: CurrentView, e: ProtocolError): CurrentView {
  if (!isObj(e)) return c;
  const sid = (e as Obj)['sessionId'];
  if (typeof sid === 'string' && sid !== c.sessionId) return c;
  if (e.code === 'seq_regress') return closeSession(c, 'protocol_violation');
  const flagged = addNotice(c, 'display_gap');
  const running = flagged.turns.find(isRunning);
  return running === undefined
    ? flagged
    : withTurn(flagged, running.sendId, (t) => (t.incomplete ? t : { ...t, incomplete: true }));
}

// ---------- reading the state ----------

/** The turn the screen shows as "the answer now": the one of the last send. Undefined before the first send. */
export function liveTurn(s: CodingState): TurnView | undefined {
  const c = s.current;
  if (c?.send.sendId === undefined) return undefined;
  return c.turns.find((t) => t.sendId === c.send.sendId);
}
