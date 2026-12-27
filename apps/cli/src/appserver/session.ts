// SPDX-License-Identifier: Apache-2.0
//
// One open session of the app-server: the state machine that lets one thing happen at a time, a runtime that is
// disposed exactly once, and the transcript a resumed session shows.
import { RPC_ERRORS, RpcError } from '@frapto/app-server-protocol';
import type { ChatMessage } from '@frapto/relay-client';
import { parseSummaryMessage, parseToolResult } from '@frapto/agent-core';
import type { Runtime } from '../compose.ts';
import type { ApprovalBridge } from './approvals.ts';

export type SessionState = 'idle' | 'turn' | 'compacting' | 'undoing' | 'closing' | 'closed';
export type Busy = 'turn' | 'compacting' | 'undoing';

export class SessionHandle {
  readonly id: string;
  readonly rt: Runtime;
  #state: SessionState = 'idle';
  #seq = 0;
  #disposed = false;
  /** The approvals of this session (set when the session is entered in the table). */
  bridge: ApprovalBridge | undefined;
  /** Aborts the turn or the compaction in progress. */
  abort: AbortController | undefined;
  /** The turn in progress, until its `turn.completed` is queued and the state is idle again. */
  running: Promise<void> | undefined;
  /** The number of the turn in progress (or of the last one). */
  turnNo = 0;
  /** Ends the turn's notifications now (exactly one `turn.completed`), whatever the loop is doing. */
  forceComplete: (() => void) | undefined;
  /** No new work is accepted: the session is about to be closed (its log broke, or the loop failed). */
  doomed = false;
  /** The end of the session in progress (the same promise for everyone who asks). */
  ending: Promise<void> | undefined;
  readonly #cleanups: (() => void)[] = [];

  constructor(id: string, rt: Runtime) {
    this.id = id;
    this.rt = rt;
  }

  get state(): SessionState {
    return this.#state;
  }
  get seq(): number {
    return this.#seq;
  }
  get closed(): boolean {
    return this.#state === 'closing' || this.#state === 'closed';
  }

  /** The sequence number of the next event of this session (rises by one, never reused). */
  nextSeq(): number {
    return ++this.#seq;
  }

  /** Starts a turn, a compaction or an undo; only one of them at a time. */
  begin(kind: Busy): void {
    if (this.closed || this.doomed)
      throw new RpcError(RPC_ERRORS.sessionClosed, { code: 'session_closed' });
    if (this.#state !== 'idle')
      throw new RpcError(RPC_ERRORS.turnInProgress, { code: 'turn_in_progress' });
    this.#state = kind;
  }

  /** Leaves a working state. A closed session stays closed. */
  end(): void {
    if (this.#state === 'turn' || this.#state === 'compacting' || this.#state === 'undoing') {
      this.#state = 'idle';
    }
  }

  /** Runs `fn` when the session is disposed (at once when it already was); never throws. */
  onClose(fn: () => void): void {
    if (!this.#disposed) {
      this.#cleanups.push(fn);
      return;
    }
    try {
      fn();
    } catch {
      // nothing to say about it
    }
  }

  /** Disposes the runtime (which releases the session lock) exactly once; never throws. */
  close(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = 'closing';
    for (const fn of this.#cleanups.splice(0)) {
      try {
        fn();
      } catch {
        // a listener that cannot be removed is not a reason to keep the lock
      }
    }
    try {
      this.rt.dispose();
    } catch {
      // the lock may not have been released, but there is nothing more to do, and nothing of the error is shown
    }
    this.#state = 'closed';
  }
}

// ------------------------------------------------------------------------------------------------ transcript

export type TranscriptItem =
  | { kind: 'user' | 'assistant'; turn: number; text: string }
  | { kind: 'tool'; turn: number; tool: string; isError: boolean; text: string }
  | { kind: 'summary'; text: string };

export const TRANSCRIPT_MAX_ITEMS = 100;
export const TRANSCRIPT_ITEM_CHARS = 4000;
const TOOL_BODY_CHARS = 200;
const SUMMARY_CHARS = 1000;
const TOOL_NAME_CHARS = 128;

/** At most `max` code points (never half a surrogate pair). */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  let n = 0;
  for (const ch of text) {
    if (n >= max) break;
    out += ch;
    n++;
  }
  return out;
}

/**
 * The newest items of the conversation, display-ready: each text goes through the session's display (escapes,
 * secrets) FIRST and is cut after, so that a cut cannot split what the redactor would have recognised.
 */
export function buildTranscript(rt: Runtime): TranscriptItem[] {
  const history: ChatMessage[] = rt.state.history;
  const trace = rt.state.trace;
  const usable = trace !== undefined && trace.turns.length === history.length;
  const render = (t: string): string => rt.display.render(t);

  // the turn of each message: from the trace, or counted from the user messages that end at the last turn
  const isReal = (m: ChatMessage): boolean =>
    m.role === 'user' && parseSummaryMessage(m) === undefined;
  let users = 0;
  if (!usable) for (const m of history) if (isReal(m)) users++;
  let seen = 0;
  const items: TranscriptItem[] = [];
  history.forEach((m, i) => {
    let turn: number;
    if (usable) turn = Math.max(1, trace.turns[i] ?? 1);
    else {
      if (isReal(m)) seen++;
      turn = Math.max(1, rt.state.turn - users + Math.max(seen, 1));
    }
    if (m.role === 'user') {
      const sum = parseSummaryMessage(m);
      if (sum !== undefined)
        items.push({ kind: 'summary', text: cut(render(sum.text), SUMMARY_CHARS) });
      else items.push({ kind: 'user', turn, text: cut(render(m.content), TRANSCRIPT_ITEM_CHARS) });
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string' && m.content !== '') {
        items.push({
          kind: 'assistant',
          turn,
          text: cut(render(m.content), TRANSCRIPT_ITEM_CHARS),
        });
      }
    } else if (m.role === 'tool') {
      const p = parseToolResult(m.content);
      if (p !== undefined) {
        items.push({
          kind: 'tool',
          turn,
          tool: cut(render(p.name), TOOL_NAME_CHARS),
          isError: p.status === 'error',
          text: cut(render(p.body), TOOL_BODY_CHARS),
        });
      }
    }
  });
  return items.slice(-TRANSCRIPT_MAX_ITEMS);
}
