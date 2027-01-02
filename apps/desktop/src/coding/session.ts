// SPDX-License-Identifier: Apache-2.0
//
// The coding screen's session: it owns the running connection's `Session`, feeds what the client reports into the
// reducer (reducer.ts) and holds the rules that tie a send to the place it was made in (plan D17, 4a review I-1/I-2,
// the same `visit` counter and `stillHere()` as ../features/chat/useChatSession.ts):
//
//  - every open (and every leave) moves `visit`; a send belongs to the visit it began in, and is checked again after
//    its LAST await, so going elsewhere while something was being written means nothing is sent;
//  - a send turns the answer on screen into the new (empty) one in the same task, before any await: the end of the
//    previous turn is never shown as the answer to this one;
//  - the lock is released in a `finally`, whatever happened, and a refused send (`turn_in_progress`) leaves none;
//  - `session.send` is called ONCE. Nothing is retried, whatever the failure (a repeated send may repeat its effect);
//  - a turn that loses its connection, times out or breaks the protocol is `unknown`, never `complete`.
// It takes no decision on an approval (approvals are the controller's of the approval task); it only records what the
// server says and what that controller reports. No text of the peer is passed on except as the reducer keeps it.
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AppServerClientError,
  type ApprovalMode,
  type ProtocolError,
  type ResumedSession,
  type Session,
  type SessionEvent,
  type Turn,
} from '@frapto/app-server-client';
import { RPC_ERRORS, type MethodResult } from '@frapto/app-server-protocol';
import { isOutcomeUnknown, sameRealCwd } from './errors';
import {
  safeUndoRequest,
  undoFailureOf,
  undoModelOf,
  type UndoModel,
  type UndoRequest,
} from './undoModel';
import {
  INITIAL_STATE,
  reduce,
  type CodingEvent,
  type CodingState,
  type SendFailureCode,
} from './reducer';

const TOO_MANY_SESSIONS = RPC_ERRORS.tooManySessions;

/** What of the client the session needs (the real `AppServerClient` fits; a test may pass less). */
export interface CodingClient {
  startSession(p: { cwd: string; approvalMode?: ApprovalMode }): Promise<Session>;
  resumeSession(p: {
    cwd: string;
    sessionId: string;
    approvalMode?: ApprovalMode;
  }): Promise<ResumedSession>;
  listSessions(p: { cwd: string }): Promise<MethodResult<'session.list'>>;
}

export interface CodingSessionDeps {
  client: CodingClient;
  /** The folder the person chose, as the shell gave it. A session opens only in a folder the server reports the same. */
  workspace: string;
  /** Ids of sends; unique for the life of the controller. Default: a counter. */
  newSendId?: () => string;
  /**
   * Anything the screen must finish before the request goes out (saving the workspace as recent, for one). It runs
   * after the send has begun on screen; the last thing the send does after it is to check it is still here.
   */
  beforeSend?: (text: string) => Promise<void>;
}

export type OpenTarget = { kind: 'new' } | { kind: 'resume'; sessionId: string };
/**
 * How an open went. `failed`: the server said no, so nothing was opened. `full`: it has no room for another conversation.
 * `unknown`: no answer came back (or the connection went): the server may have opened it, and nothing is sent again.
 * `refused`: it opened in another folder than the one chosen, and was closed again.
 */
export type OpenResult = 'opened' | 'stale' | 'refused' | 'failed' | 'full' | 'unknown';
export type RefreshResult = 'ok' | 'stale' | 'failed';

export type SendResult =
  /** The request went out; `done` settles when the turn is over (and never rejects). */
  | { status: 'started'; sendId: string; done: Promise<void> }
  /** No session, a turn is running, the session is closed, or the text is empty. Nothing happened. */
  | { status: 'refused' }
  /** The screen was left (or another session opened) before the request went out. Nothing was sent. */
  | { status: 'stale' }
  /** The request was refused before anything was written, or failed without a session to follow. */
  | { status: 'failed' };

/**
 * How a press of Stop went. `asked`: the server said it is stopping the turn. `nothing`: it said nothing was running (the turn was
 * ending anyway). `already`: this turn was asked to stop before (or is being asked now): no second request. `unknown`: no answer
 * came (or the connection went): the turn may or may not be stopping; a later press asks again (stopping is idempotent).
 */
export type StopResult = 'asked' | 'nothing' | 'already' | 'unknown';

/** The two modes this screen can choose. `full-auto` is not among them and is never sent (plan D12). */
export type SelectableMode = 'suggest' | 'auto-edit';
export type ModeResult =
  /** `mode` is what the SERVER reported, which may differ from what was asked. */
  | { kind: 'changed'; mode: ApprovalMode }
  | { kind: 'turn_running' }
  | { kind: 'no_session' }
  | { kind: 'refused' }
  | { kind: 'unknown' };

export type UndoResult =
  | { kind: 'report'; model: UndoModel }
  | { kind: 'turn_running' }
  | { kind: 'no_session' }
  | { kind: 'refused' }
  | { kind: 'unknown' };

export interface CodingController {
  getState(): CodingState;
  subscribe(listener: () => void): () => void;
  /** The folder changed (or was cleared). Leaves whatever was open. */
  setWorkspace(path: string | undefined): void;
  refreshSessions(): Promise<RefreshResult>;
  open(target: OpenTarget, o?: { approvalMode?: ApprovalMode }): Promise<OpenResult>;
  send(text: string): Promise<SendResult>;
  /** Asks the server to interrupt the turn. Idempotent; false when there was nothing to interrupt or it failed. */
  interrupt(): Promise<boolean>;
  /**
   * The Stop key: stops the running turn, ONCE per turn (a held or repeated press asks nothing more). The answer is said as it
   * came; nothing is said to have stopped before the server's `turn.completed`. Whoever waits to be asked is told no by the client.
   */
  stop(): Promise<StopResult>;
  /**
   * Changes the approval mode of the open conversation (one request, never repeated, not while a turn runs). Only the two
   * selectable modes go out; the answer carries the mode the server reports.
   */
  setApprovalMode(mode: SelectableMode): Promise<ModeResult>;
  /**
   * Undoes the last turn's changes (one request, the client's own 60 s wait, never repeated). Not while a turn runs.
   * A timeout or a closed connection is `unknown`: the files may or may not have been restored.
   */
  undo(req?: UndoRequest): Promise<UndoResult>;
  /** For the approval controller: an approval was asked / was cancelled on this side (signal aborted). */
  approvalAsked(req: {
    sessionId: string;
    turn: number;
    toolCallId: string;
    approvalId: string;
  }): void;
  approvalCancelled(sessionId: string, approvalId: string): void;
  /** For the client's `onProtocolError`. */
  protocolError(e: ProtocolError): void;
  /** The connection ended. */
  connectionLost(): void;
  /** Leaves: nothing that is still going on is shown or sent any more. Idempotent. */
  dispose(): void;
}

/** A failure of the client as a fixed code, and whether the request may have taken effect. */
export function sendFailureOf(e: unknown): { code: SendFailureCode; unknown: boolean } {
  const unknown = isOutcomeUnknown(e);
  if (!(e instanceof AppServerClientError)) return { code: 'unexpected', unknown: true };
  switch (e.code) {
    case 'closed':
      return { code: 'connection_closed', unknown };
    case 'session_closed':
      return { code: 'session_closed', unknown };
    case 'timeout':
      return { code: 'no_answer', unknown };
    case 'protocol_violation':
      return { code: 'protocol_violation', unknown };
    case 'client_overflow':
      return { code: 'too_fast', unknown };
    case 'invalid_response':
      return { code: 'invalid_answer', unknown };
    case 'rpc':
      return { code: 'send_refused', unknown };
    case 'turn_in_progress':
      return { code: 'turn_in_progress', unknown };
    case 'invalid_argument':
    case 'version_mismatch':
      return { code: 'send_invalid', unknown };
    default:
      return { code: 'unexpected', unknown: true };
  }
}

export function createCodingController(deps: CodingSessionDeps): CodingController {
  let state: CodingState = reduce(INITIAL_STATE, { type: 'workspace', path: deps.workspace });
  const listeners = new Set<() => void>();
  let counter = 0;
  const newSendId = deps.newSendId ?? (() => `send-${++counter}`);

  /** Moves whenever a session is opened (or opened again) or the screen is left. */
  let visit = 0;
  let disposed = false;
  /** Who may send: set while a send is in progress, so two cannot overlap. */
  let lock: symbol | null = null;
  let session: Session | undefined;
  /** The send whose turn Stop was pressed for (a second press for it asks nothing). */
  let stopAsked: string | undefined;
  const unsubscribe: (() => void)[] = [];

  const dispatch = (e: CodingEvent): void => {
    if (disposed) return;
    const next = reduce(state, e);
    if (next === state) return;
    state = next;
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // a listener that throws must not stop the others
      }
    }
  };

  const detach = (): void => {
    for (const u of unsubscribe.splice(0)) u();
    session = undefined;
  };

  const sessionEvent = (s: Session, ev: SessionEvent, visitAt: number): void => {
    if (visit === visitAt && session === s)
      dispatch({ type: 'notify', sessionId: s.id, event: ev });
  };

  const attach = (s: Session, visitAt: number): void => {
    unsubscribe.push(
      s.on('warning', (params) =>
        sessionEvent(s, { method: 'session.warning', params } as SessionEvent, visitAt),
      ),
      s.on('closed', ({ reason }) => {
        if (visit !== visitAt || session !== s) return;
        dispatch({
          type: 'notify',
          sessionId: s.id,
          event: {
            method: 'session.closed',
            params: { sessionId: s.id, seq: 1, reason },
          } as SessionEvent,
        });
      }),
    );
  };

  const self: CodingController = {
    getState: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },

    setWorkspace(path) {
      visit += 1;
      lock = null;
      const old = session;
      detach();
      if (old !== undefined) void old.close().catch(() => {});
      dispatch({ type: 'workspace', path });
      dispatch({ type: 'leave' });
    },

    async refreshSessions() {
      const at = visit;
      const cwd = state.workspace;
      if (cwd === undefined || disposed) return 'stale';
      try {
        const r = await deps.client.listSessions({ cwd });
        if (visit !== at || disposed || state.workspace !== cwd) return 'stale';
        dispatch({ type: 'sessions', sessions: r.sessions });
        return 'ok';
      } catch {
        // what was shown stays; the caller says so (a fixed sentence, never the server's words)
        return visit === at ? 'failed' : 'stale';
      }
    },

    async open(target, o = {}) {
      const cwd = state.workspace;
      if (cwd === undefined || disposed) return 'refused';
      visit += 1;
      const at = visit;
      lock = null;
      const previous = session;
      detach();
      if (previous !== undefined) void previous.close().catch(() => {});
      dispatch({ type: 'leave' }); // nothing of the old session is on screen while this opens
      let opened: Session | undefined;
      try {
        const p = { cwd, approvalMode: o.approvalMode ?? ('suggest' as const) };
        opened =
          target.kind === 'new'
            ? await deps.client.startSession(p)
            : await deps.client.resumeSession({ ...p, sessionId: target.sessionId });
      } catch (e) {
        if (visit !== at) return 'stale';
        if (
          e instanceof AppServerClientError &&
          e.code === 'rpc' &&
          e.rpcCode === TOO_MANY_SESSIONS
        ) {
          return 'full';
        }
        return isOutcomeUnknown(e) ? 'unknown' : 'failed';
      }
      // left meanwhile: the session that was opened is closed again and nothing of it is shown
      if (visit !== at || disposed) {
        void opened.close().catch(() => {});
        return 'stale';
      }
      // the folder the server opened must be the folder the person chose (it may have been swapped for a link)
      if (!sameRealCwd(cwd, opened.info.cwd)) {
        void opened.close().catch(() => {});
        return 'refused';
      }
      session = opened;
      attach(opened, at);
      const transcript = 'transcript' in opened ? (opened as ResumedSession).transcript : undefined;
      dispatch({
        type: 'opened',
        sessionId: opened.id,
        ...(transcript !== undefined ? { transcript } : {}),
        hadWarnings: opened.info.warnings.length > 0,
      });
      return 'opened';
    },

    async send(raw) {
      const s = session;
      const c = state.current;
      if (
        disposed ||
        s === undefined ||
        c === undefined ||
        s.isClosed ||
        c.closed !== undefined ||
        c.send.phase !== 'idle' ||
        lock !== null ||
        typeof raw !== 'string' ||
        raw.trim() === ''
      ) {
        return { status: 'refused' };
      }
      const mine = Symbol('send');
      lock = mine;
      // A send belongs to the visit it began in.
      const visitAtStart = visit;
      const stillHere = (): boolean => visit === visitAtStart && !disposed && session === s;
      const sendId = newSendId();
      // Before any await: the answer on screen is this send's (empty) one, not the last turn's end (I-2).
      dispatch({ type: 'send', sendId });
      const release = (): void => {
        if (lock === mine) lock = null;
      };
      let turn: Turn;
      try {
        await deps.beforeSend?.(raw);
        // the last await is behind us: still in the place the send began in? (I-1)
        if (!stillHere()) {
          dispatch({ type: 'sendCancelled', sendId });
          release();
          return { status: 'stale' };
        }
        turn = s.send(raw);
      } catch (e) {
        // nothing was sent (beforeSend failed) or the request was refused before it was written
        if (stillHere()) {
          // `session.send` throws only for what it checks locally, before writing: the outcome is known
          dispatch(
            e instanceof AppServerClientError
              ? { type: 'sendFailed', sendId, code: sendFailureOf(e).code, unknown: false }
              : { type: 'sendCancelled', sendId },
          );
        }
        release();
        return { status: 'failed' };
      }
      const done = follow(s, turn, sendId, stillHere).finally(release);
      return { status: 'started', sendId, done };
    },

    async interrupt() {
      return (await self.stop()) === 'asked';
    },

    async stop() {
      const s = session;
      const sendId = state.current?.send.sendId;
      if (s === undefined || sendId === undefined || state.current?.send.phase !== 'active') {
        return 'nothing';
      }
      if (stopAsked === sendId) return 'already';
      stopAsked = sendId;
      dispatch({ type: 'stopRequested', sendId });
      try {
        const interrupted = await s.interrupt();
        return interrupted ? 'asked' : 'nothing';
      } catch {
        // nobody can say whether it was heard: the next press may ask again
        if (stopAsked === sendId) stopAsked = undefined;
        return 'unknown';
      }
    },

    async setApprovalMode(mode) {
      if (mode !== 'suggest' && mode !== 'auto-edit') return { kind: 'refused' };
      const s = session;
      const c = state.current;
      if (disposed || s === undefined || c === undefined || c.closed !== undefined || s.isClosed) {
        return { kind: 'no_session' };
      }
      if (c.send.phase !== 'idle' || lock !== null) return { kind: 'turn_running' };
      const mine = Symbol('mode');
      lock = mine;
      const at = visit;
      const stillHere = (): boolean => visit === at && !disposed && session === s;
      try {
        const r = await s.setApproval(mode);
        if (!stillHere()) return { kind: 'no_session' };
        return { kind: 'changed', mode: r.mode };
      } catch (e) {
        return stillHere() ? { kind: undoFailureOf(e) } : { kind: 'no_session' };
      } finally {
        if (lock === mine) lock = null;
      }
    },

    async undo(req = {}) {
      const s = session;
      const c = state.current;
      if (disposed || s === undefined || c === undefined || c.closed !== undefined || s.isClosed) {
        return { kind: 'no_session' };
      }
      if (c.send.phase !== 'idle' || lock !== null) return { kind: 'turn_running' };
      // Only nothing or one confirmed path goes out (never `force`, never an outside file: the host refuses both).
      const safe = safeUndoRequest(req, state.workspace);
      if (safe === null) return { kind: 'refused' };
      // An undo holds the same lock as a send: no send and no second undo while it is in flight (review I-2).
      const mine = Symbol('undo');
      lock = mine;
      const at = visit;
      // Still the place the undo began in? Checked after the await, whether it answered or failed.
      const stillHere = (): boolean => visit === at && !disposed && session === s;
      try {
        const model = undoModelOf(await s.undo(safe), state.workspace);
        if (!stillHere()) return { kind: 'no_session' };
        return model.headline === 'turn_running'
          ? { kind: 'turn_running' }
          : { kind: 'report', model };
      } catch (e) {
        return stillHere() ? { kind: undoFailureOf(e) } : { kind: 'no_session' };
      } finally {
        if (lock === mine) lock = null;
      }
    },

    approvalAsked(r) {
      dispatch({ type: 'approvalAsked', ...r });
    },
    approvalCancelled(sessionId, approvalId) {
      dispatch({ type: 'approvalCancelled', sessionId, approvalId });
    },
    protocolError(error) {
      dispatch({ type: 'protocolError', error });
    },
    connectionLost() {
      dispatch({ type: 'connectionLost' });
    },

    dispose() {
      if (disposed) return;
      visit += 1;
      const old = session;
      detach();
      // nobody is left to answer an approval: the turn is interrupted and the session closed (best effort)
      if (old !== undefined) {
        void old
          .interrupt()
          .catch(() => false)
          .then(() => old.close())
          .catch(() => {});
      }
      disposed = true;
      lock = null;
      listeners.clear();
    },
  };

  /** Reads the turn to its end and reports it. Never rejects. */
  async function follow(
    s: Session,
    turn: Turn,
    sendId: string,
    stillHere: () => boolean,
  ): Promise<void> {
    try {
      for await (const event of turn.events) {
        if (stillHere()) dispatch({ type: 'notify', sessionId: s.id, sendId, event });
      }
    } catch {
      // the reason comes from `completed`
    }
    let failure: unknown;
    let failed = false;
    try {
      await turn.completed;
    } catch (e) {
      failed = true;
      failure = e;
    }
    if (!stillHere()) return;
    // a turn the server did not finish (or whose request failed) is not a complete one
    const t = state.current?.turns.find((x) => x.sendId === sendId);
    if (t?.status === 'running') {
      const f = failed
        ? sendFailureOf(failure)
        : { code: 'connection_closed' as const, unknown: true };
      dispatch({ type: 'sendFailed', sendId, code: f.code, unknown: f.unknown });
    }
  }

  return self;
}

// ---------- the hook ----------

const NOOP_CONTROLLER_STATE: CodingState = INITIAL_STATE;

/**
 * The controller for a screen: made when the screen mounts, disposed when it leaves. `deps` must be stable (memoised
 * by the caller); a new `deps` is a new controller (the old one is disposed: its session is closed).
 */
export function useCodingSession(deps: CodingSessionDeps): {
  controller: CodingController | null;
  state: CodingState;
} {
  const [controller, setController] = useState<CodingController | null>(null);
  useEffect(() => {
    const c = createCodingController(deps);
    setController(c);
    return () => {
      c.dispose();
      setController(null);
    };
  }, [deps]);
  const subscribe = useMemo(
    () => (l: () => void) => controller?.subscribe(l) ?? (() => undefined),
    [controller],
  );
  const state = useSyncExternalStore(
    subscribe,
    () => controller?.getState() ?? NOOP_CONTROLLER_STATE,
    () => NOOP_CONTROLLER_STATE,
  );
  return { controller, state };
}
