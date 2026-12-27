// SPDX-License-Identifier: Apache-2.0
//
// The state of the screen as a pure function of the events: no Ink, no React, no clock. `AgentEvent`s (what the loop
// reports) and `UiAction`s (what the person did) go in; items and flags come out.
//
//  - Items are in the order they happened. The leading run of FINISHED items (`printed`) is handed to the terminal's
//    scrollback once and never touched again; only the rest is redrawn. A streaming answer that grows long is cut into
//    finished pieces so that the redrawn part stays small (no layout work that grows with the answer).
//  - Text in events is already display-safe (the loop sanitised and redacted it); the view still passes it through the
//    display, so nothing here depends on that.
//  - What a `retrying` event discards is the live text of the failed model call. A piece that already went to the
//    scrollback cannot be taken back; the notice says the answer is repeated.
import { isExternalTool } from './mcp-view.ts';
import { wrapProse } from './width.ts';
import type { ActionSummary, AgentEvent, ApprovalMode, DetailCode } from '@frapto/agent-core';
import type { RelayMeta, Usage } from '@frapto/relay-client';
import type { MessageKey, Params } from '../messages/index.ts';
import type { GlyphName } from './theme.ts';

export type ToolStatus = 'running' | 'waiting' | 'ok' | 'failed' | 'rejected';
/** `ok` is a notice that says something worked (a ✓ line); the others are as they were. */
export type Tone = 'info' | 'ok' | 'warn' | 'error';

export type Item =
  | { kind: 'user'; key: number; text: string }
  | { kind: 'assistant'; key: number; text: string; done: boolean; cont?: true; partial?: true }
  | {
      kind: 'tool';
      key: number;
      id: string;
      tool: string;
      /** One line for the ledger: the command, or the summary the tool gave. */
      summary: string;
      action: ActionSummary;
      status: ToolStatus;
      /** For `rejected`: who said no. */
      by?: 'user' | 'policy';
      preview?: string;
    }
  | {
      kind: 'notice';
      key: number;
      text: string;
      tone: Tone;
      /** When present the view shows the localised sentence; `text` is the English fallback / detail. */
      msg?: { key: MessageKey; params?: Params };
      /** A glyph other than the one the tone gets (the view still has the ASCII form of it). */
      mark?: GlyphName;
    };

export interface PendingApproval {
  id: string;
  tool: string;
  summary: ActionSummary;
  reason: string;
  canRemember: boolean;
  hazards: number;
  nonAscii: number;
}

export interface UiState {
  items: Item[];
  busy: boolean;
  pendingApproval?: PendingApproval | undefined;
  usage: Usage;
  relay?: RelayMeta;
  mode: ApprovalMode;
  route: string;
  /** Messages typed while a turn runs; they are sent one by one afterwards. */
  queue: string[];
  /** How many leading items are final and already given to the scrollback. */
  printed: number;
  /** Bumped by /new so that the scrollback list starts again. */
  epoch: number;
  turn: number;
  nextKey: number;
  /** Where the current model call's items start (what a `retrying` takes back). */
  callStart: number;
  /** The screen: how much of a live answer may stay in the redrawn part. */
  viewport: Viewport;
  /** Set while a `/compact` that is no part of a turn runs (so the status line can say what Ctrl-C does). */
  compacting?: boolean;
  /** How many times old tool results were trimmed since this conversation was opened (not stored with the session). */
  elisions: number;
}

export interface Viewport {
  rows: number;
  /** Columns of text (already capped, as the views get it). */
  columns: number;
}

export type UiAction =
  | { type: 'user_submitted'; text: string }
  | { type: 'queued'; text: string }
  | { type: 'dequeued' }
  | { type: 'notice'; text: string; tone?: Tone; msg?: { key: MessageKey; params?: Params } }
  | { type: 'mode'; mode: ApprovalMode }
  | { type: 'route'; route: string }
  | { type: 'reset' }
  | { type: 'viewport'; rows: number; columns: number }
  | { type: 'approval_dropped'; id: string }
  /** A `/compact` is over, whatever its events said (a bug in it ends it without one). */
  | { type: 'compaction_ended' };

/**
 * A live answer taller than the screen allows is cut into a finished piece (handed to the scrollback once) and a
 * live tail: Ink redraws the live region on every change, and a region taller than the screen is written into
 * scrollback again each time. The room is the screen less the status line, the prompt and a margin.
 */
export const LIVE_RESERVED_ROWS = 6;
export const LIVE_MIN_ROWS = 4;
/** Whatever the screen, an answer this long (in characters) is cut. */
export const LIVE_MAX_CHARS = 6000;
export const LIVE_KEEP_CHARS = 200;

export const liveRows = (rows: number): number =>
  Math.max(LIVE_MIN_ROWS, rows - LIVE_RESERVED_ROWS);

export function initialState(o: {
  mode: ApprovalMode;
  route: string;
  viewport?: Viewport;
}): UiState {
  return {
    items: [],
    busy: false,
    usage: { promptTokens: 0, completionTokens: 0 },
    mode: o.mode,
    route: o.route,
    queue: [],
    printed: 0,
    epoch: 0,
    turn: 0,
    nextKey: 1,
    callStart: 0,
    viewport: o.viewport ?? { rows: 24, columns: 80 },
    elisions: 0,
  };
}

export function isFinal(i: Item): boolean {
  switch (i.kind) {
    case 'assistant':
      return i.done;
    case 'tool':
      return i.status !== 'running' && i.status !== 'waiting';
    default:
      return true;
  }
}

function settle(s: UiState): UiState {
  let n = s.printed;
  while (n < s.items.length && isFinal(s.items[n] as Item)) n++;
  return n === s.printed ? s : { ...s, printed: n };
}

const lineOf = (a: ActionSummary): string => {
  const first = (a.command ?? a.summary).split('\n')[0] ?? '';
  const more = (a.command ?? a.summary).includes('\n');
  return more ? `${first} …` : first;
};

function push(s: UiState, make: (key: number) => Item): UiState {
  return { ...s, items: [...s.items, make(s.nextKey)], nextKey: s.nextKey + 1 };
}

function replaceAt(items: Item[], i: number, item: Item): Item[] {
  const out = items.slice();
  out[i] = item;
  return out;
}

/** Rows a text takes when wrapped as the transcript wraps model text (indented by two). */
export const rowsOf = (text: string, columns: number): number =>
  wrapProse(text, Math.max(8, columns - 2)).length;

/** A cut inside one long paragraph: at a space when there is one, never between the halves of a surrogate pair. */
function cutInside(text: string, from: number, limit: number): number {
  const lim = Math.max(from, limit);
  let at = text.lastIndexOf(' ', lim);
  at = at > from ? at + 1 : lim;
  const c = text.charCodeAt(at - 1);
  if (c >= 0xd800 && c <= 0xdbff) at -= 1;
  return at > 0 && at < text.length ? at : -1;
}

/**
 * Where to cut a growing live answer so that a finished head can be handed over, or -1. The tail that stays live is
 * a third of the room (at least two rows): the cut falls on a paragraph start, or inside one long paragraph.
 */
export function cutPoint(text: string, view: Viewport): number {
  const room = liveRows(view.rows);
  const keep = Math.max(2, Math.floor(room / 3));
  const w = Math.max(8, view.columns - 2);
  const tooLong = text.length > LIVE_MAX_CHARS;
  if (!tooLong && rowsOf(text, view.columns) <= room) return -1;
  let rows = 0;
  let paraEnd = text.length;
  let tailStart = text.length;
  for (;;) {
    const start = paraEnd === 0 ? 0 : text.lastIndexOf('\n', paraEnd - 1) + 1;
    const r = wrapProse(text.slice(start, paraEnd), w).length;
    if (rows + r > keep) {
      if (rows === 0) return cutInside(text, start, text.length - keep * w);
      return tailStart < text.length ? tailStart : -1;
    }
    rows += r;
    tailStart = start;
    if (start === 0) {
      return tooLong ? cutInside(text, 0, text.length - LIVE_KEEP_CHARS) : -1;
    }
    paraEnd = start - 1;
  }
}

/** Hands the finished head of a too tall live answer to the scrollback. */
function cutLive(s: UiState): UiState {
  const live = s.items[s.items.length - 1];
  if (live === undefined || live.kind !== 'assistant' || live.done) return s;
  const cut = cutPoint(live.text, s.viewport);
  if (cut <= 0 || cut >= live.text.length) return s;
  const head: Item = {
    kind: 'assistant',
    key: s.nextKey,
    text: live.text.slice(0, cut),
    done: true,
    ...(live.cont === true ? { cont: true as const } : {}),
  };
  const tail: Item = { ...live, text: live.text.slice(cut), cont: true };
  const items = s.items.slice(0, -1);
  items.push(head, tail);
  return { ...s, items, nextKey: s.nextKey + 1 };
}

function appendDelta(s: UiState, text: string): UiState {
  const last = s.items[s.items.length - 1];
  let next: UiState;
  if (last !== undefined && last.kind === 'assistant' && !last.done) {
    next = {
      ...s,
      items: replaceAt(s.items, s.items.length - 1, { ...last, text: last.text + text }),
    };
  } else {
    next = push(s, (key) => ({ kind: 'assistant', key, text, done: false }));
  }
  return cutLive(next);
}

function finishLive(s: UiState, partial: boolean): UiState {
  const last = s.items[s.items.length - 1];
  if (last === undefined || last.kind !== 'assistant' || last.done) return s;
  const done: Item = { ...last, done: true, ...(partial ? { partial: true as const } : {}) };
  return { ...s, items: replaceAt(s.items, s.items.length - 1, done) };
}

function setTool(
  s: UiState,
  id: string,
  f: (t: Extract<Item, { kind: 'tool' }>) => Extract<Item, { kind: 'tool' }>,
): UiState {
  for (let i = s.items.length - 1; i >= 0; i--) {
    const it = s.items[i];
    if (it !== undefined && it.kind === 'tool' && it.id === id) {
      return { ...s, items: replaceAt(s.items, i, f(it)) };
    }
  }
  return s;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(a.estimated === true || b.estimated === true ? { estimated: true } : {}),
  };
}

/**
 * The sentence for a `turn_completed.detailCode`. `log_broken` and `checkpoint_failed` have none: they come with an
 * `error` event that already says it. A `Record` over the codes, so a new code is a compile error until it is placed.
 */
const DETAIL_NOTICE: Readonly<Record<DetailCode, MessageKey | undefined>> = {
  output_limit: 'tui.detail.output_limit',
  content_filter: 'tui.detail.content_filter',
  tool_call_limit: 'tui.detail.tool_call_limit',
  token_budget: 'tui.detail.token_budget',
  wall_clock: 'tui.detail.wall_clock',
  log_broken: undefined,
  checkpoint_failed: undefined,
  context_full: 'tui.detail.context_full',
};

const notice = (
  s: UiState,
  text: string,
  tone: Tone,
  msg?: { key: MessageKey; params?: Params },
  mark?: GlyphName,
): UiState =>
  push(s, (key) => ({
    kind: 'notice',
    key,
    text,
    tone,
    ...(msg !== undefined ? { msg } : {}),
    ...(mark !== undefined ? { mark } : {}),
  }));

const withoutCompacting = (s: UiState): UiState => {
  return s.compacting === true ? { ...s, compacting: false } : s;
};

/** 84_100 -> "84k", 9_540 -> "9.5k", 640 -> "640": a size for one short line, not a measurement. */
export function shortTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(Math.round(n / 100) / 10).toString()}k`;
  return `${Math.round(n / 1000)}k`;
}

export function reduce(s: UiState, a: AgentEvent | UiAction): UiState {
  return settle(step(s, a));
}

function step(s: UiState, a: AgentEvent | UiAction): UiState {
  switch (a.type) {
    // ---- what the person did
    case 'user_submitted':
      return push({ ...s, busy: true }, (key) => ({ kind: 'user', key, text: a.text }));
    case 'queued':
      return { ...s, queue: [...s.queue, a.text] };
    case 'dequeued':
      return { ...s, queue: s.queue.slice(1) };
    case 'notice':
      return notice(s, a.text, a.tone ?? 'info', a.msg);
    case 'mode':
      return { ...s, mode: a.mode };
    case 'route':
      return { ...s, route: a.route };
    case 'reset':
      return {
        ...initialState({ mode: s.mode, route: s.route, viewport: s.viewport }),
        usage: { promptTokens: 0, completionTokens: 0 },
        epoch: s.epoch + 1,
        queue: s.queue,
      };
    case 'compaction_ended':
      return withoutCompacting(s);
    case 'viewport':
      return a.rows === s.viewport.rows && a.columns === s.viewport.columns
        ? s
        : cutLive({ ...s, viewport: { rows: a.rows, columns: a.columns } });
    case 'approval_dropped':
      return s.pendingApproval?.id === a.id ? { ...s, pendingApproval: undefined } : s;

    // ---- what the agent reports
    case 'turn_started':
      return {
        ...s,
        busy: true,
        turn: a.turn,
        callStart: s.items.length,
        pendingApproval: undefined,
      };
    case 'relay_meta':
      return { ...s, relay: a.meta, callStart: s.items.length };
    case 'message_delta':
      return a.text === '' ? s : appendDelta(s, a.text);
    case 'retrying': {
      // the live text of the failed call is not in the history: take it back (what is already in the scrollback stays)
      const keep = Math.max(s.callStart, s.printed);
      const items = s.items.slice(0, keep);
      return notice({ ...s, items }, a.reason, 'warn', { key: 'tui.retrying' });
    }
    case 'assistant_message': {
      const last = s.items[s.items.length - 1];
      if (last !== undefined && last.kind === 'assistant' && !last.done) {
        return finishLive(s, a.partial === true);
      }
      if (a.text === '') return s;
      return push(s, (key) => ({
        kind: 'assistant',
        key,
        text: a.text,
        done: true,
        ...(a.partial === true ? { partial: true as const } : {}),
      }));
    }
    case 'tool_proposed':
      return push(finishLive(s, false), (key) => ({
        kind: 'tool',
        key,
        id: a.id,
        tool: a.tool,
        summary: lineOf(a.summary),
        action: a.summary,
        status: 'running',
      }));
    case 'approval_requested':
      return setTool(
        {
          ...s,
          pendingApproval: {
            id: a.id,
            tool: a.tool,
            summary: a.summary,
            reason: a.reason,
            canRemember: a.canRemember && !isExternalTool(a.tool),
            hazards: a.hazards,
            nonAscii: a.nonAscii,
          },
        },
        a.id,
        (t) => ({ ...t, status: 'waiting' }),
      );
    case 'approval_resolved': {
      const cleared = s.pendingApproval?.id === a.id ? { ...s, pendingApproval: undefined } : s;
      return setTool(cleared, a.id, (t) =>
        a.decision === 'approve' || a.decision === 'approve_always'
          ? { ...t, status: 'running' }
          : { ...t, status: 'rejected', by: a.decision === 'denied' ? 'policy' : 'user' },
      );
    }
    case 'tool_completed': {
      const known = s.items.some((i) => i.kind === 'tool' && i.id === a.id);
      if (!known) {
        return push(s, (key) => ({
          kind: 'tool',
          key,
          id: a.id,
          tool: a.tool,
          summary: '',
          action: { summary: '', paths: [] },
          status: a.isError ? 'failed' : 'ok',
          preview: a.preview,
        }));
      }
      return setTool(s, a.id, (t) => ({
        ...t,
        status: t.status === 'rejected' ? 'rejected' : a.isError ? 'failed' : 'ok',
        preview: a.preview,
      }));
    }
    case 'error':
      return notice(s, a.message, 'error', {
        key: `tui.error.${a.code}` as MessageKey,
        ...(a.outcomeUnknown === true ? { params: { unknown: 1 } } : {}),
      });
    case 'turn_completed': {
      let next = finishLive(s, false);
      // the contract says every call is completed; a call that was not is shown as failed rather than as running
      next = {
        ...next,
        items: next.items.map((i) =>
          i.kind === 'tool' && (i.status === 'running' || i.status === 'waiting')
            ? { ...i, status: 'failed' as const }
            : i,
        ),
      };
      next = {
        ...next,
        busy: false,
        pendingApproval: undefined,
        usage: addUsage(next.usage, a.usage),
      };
      if (a.stopReason === 'aborted')
        return notice(next, 'Stopped.', 'info', { key: 'tui.stopped' });
      // The code picks the sentence (the English `detail` stays as the fallback text). A stop that is an `error`
      // already has its own sentence from the `error` event, so it gets no second notice, whatever the code: a turn
      // that ends for `context_full` must not use the stop reason `error` unless it also emits an `error` event.
      // (`hasOwn`: an event that was deserialised can carry any string, `constructor` is not a code)
      const coded =
        a.detailCode !== undefined && Object.hasOwn(DETAIL_NOTICE, a.detailCode)
          ? DETAIL_NOTICE[a.detailCode]
          : undefined;
      if (coded !== undefined && a.stopReason !== 'error')
        return notice(next, a.detail ?? '', 'warn', { key: coded });
      if (a.stopReason === 'max_tool_calls')
        return notice(next, a.detail ?? '', 'warn', { key: 'tui.stop.max_tool_calls' });
      if (a.stopReason === 'budget')
        return notice(next, a.detail ?? '', 'warn', { key: 'tui.stop.budget' });
      if (a.stopReason === 'complete' && a.detail !== undefined && a.detail !== '')
        return notice(next, a.detail, 'warn');
      return next;
    }
    // ---- compaction: numbers and codes only. The summary is never in an event, and the loop's own English
    // sentence (`message`) is not shown: the sentence the person reads comes from the code, in their language.
    case 'compaction_started':
      return notice(
        s.busy ? s : { ...s, compacting: true },
        '',
        'info',
        { key: 'tui.compact.started' },
        'compact',
      );
    case 'compaction_completed':
      return notice(
        a.method === 'elision'
          ? { ...withoutCompacting(s), elisions: s.elisions + 1 }
          : withoutCompacting(s),
        '',
        'ok',
        {
          key: a.method === 'elision' ? 'tui.compact.elided' : 'tui.compact.done',
          params: { before: shortTokens(a.beforeTokens), after: shortTokens(a.afterTokens) },
        },
      );
    case 'compaction_failed': {
      const e = withoutCompacting(s);
      if (a.code === 'nothing_to_compact')
        return notice(e, '', 'info', { key: 'tui.compact.nothing' });
      if (a.code === 'aborted')
        return notice(e, '', 'warn', { key: 'tui.compact.aborted' }, 'failed');
      return notice(
        e,
        '',
        'warn',
        {
          key:
            a.fallback === 'stopped'
              ? 'tui.compact.failed_stopped'
              : a.fallback === 'elided'
                ? 'tui.compact.failed_elided'
                : 'tui.compact.failed_continued',
          params: { code: a.code },
        },
        'failed',
      );
    }
    default:
      return s;
  }
}
