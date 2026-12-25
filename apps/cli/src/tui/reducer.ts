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
import type { ActionSummary, AgentEvent, ApprovalMode } from '@frapto/agent-core';
import type { RelayMeta, Usage } from '@frapto/relay-client';
import type { MessageKey, Params } from '../messages/index.ts';

export type ToolStatus = 'running' | 'waiting' | 'ok' | 'failed' | 'rejected';
export type Tone = 'info' | 'warn' | 'error';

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
}

export type UiAction =
  | { type: 'user_submitted'; text: string }
  | { type: 'queued'; text: string }
  | { type: 'dequeued' }
  | { type: 'notice'; text: string; tone?: Tone; msg?: { key: MessageKey; params?: Params } }
  | { type: 'mode'; mode: ApprovalMode }
  | { type: 'route'; route: string }
  | { type: 'reset' }
  | { type: 'approval_dropped'; id: string };

/** A live answer longer than this is cut into a finished piece and a live tail. */
export const LIVE_MAX_LINES = 24;
export const LIVE_KEEP_LINES = 6;
export const LIVE_MAX_CHARS = 6000;
export const LIVE_KEEP_CHARS = 200;

export function initialState(o: { mode: ApprovalMode; route: string }): UiState {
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

/** Where to cut a growing live answer so that a finished head can be handed over, or -1. */
export function cutPoint(text: string): number {
  let lines = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  if (lines > LIVE_MAX_LINES) {
    // keep the last LIVE_KEEP_LINES lines (and the partial one) live
    let seen = 0;
    for (let i = text.length - 1; i >= 0; i--) {
      if (text.charCodeAt(i) === 10 && ++seen === LIVE_KEEP_LINES) return i + 1;
    }
  }
  if (text.length > LIVE_MAX_CHARS) {
    const limit = text.length - LIVE_KEEP_CHARS;
    let at = Math.max(text.lastIndexOf('\n', limit), text.lastIndexOf(' ', limit));
    if (at <= 0) at = limit;
    else at += 1;
    // never between the halves of a surrogate pair
    const c = text.charCodeAt(at - 1);
    if (c >= 0xd800 && c <= 0xdbff) at -= 1;
    return at > 0 ? at : -1;
  }
  return -1;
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
  const live = next.items[next.items.length - 1];
  if (live === undefined || live.kind !== 'assistant') return next;
  const cut = cutPoint(live.text);
  if (cut <= 0 || cut >= live.text.length) return next;
  const head: Item = {
    kind: 'assistant',
    key: next.nextKey,
    text: live.text.slice(0, cut),
    done: true,
    ...(live.cont === true ? { cont: true as const } : {}),
  };
  const tail: Item = { ...live, text: live.text.slice(cut), cont: true };
  const items = next.items.slice(0, -1);
  items.push(head, tail);
  return { ...next, items, nextKey: next.nextKey + 1 };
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

const notice = (
  s: UiState,
  text: string,
  tone: Tone,
  msg?: { key: MessageKey; params?: Params },
): UiState =>
  push(s, (key) => ({
    kind: 'notice',
    key,
    text,
    tone,
    ...(msg !== undefined ? { msg } : {}),
  }));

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
        ...initialState({ mode: s.mode, route: s.route }),
        usage: { promptTokens: 0, completionTokens: 0 },
        epoch: s.epoch + 1,
        queue: s.queue,
      };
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
            canRemember: a.canRemember,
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
      if (a.stopReason === 'max_tool_calls')
        return notice(next, a.detail ?? '', 'warn', { key: 'tui.stop.max_tool_calls' });
      if (a.stopReason === 'budget')
        return notice(next, a.detail ?? '', 'warn', { key: 'tui.stop.budget' });
      if (a.stopReason === 'complete' && a.detail !== undefined && a.detail !== '')
        return notice(next, a.detail, 'warn');
      return next;
    }
    default:
      return s;
  }
}
