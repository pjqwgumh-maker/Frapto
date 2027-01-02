// SPDX-License-Identifier: Apache-2.0
//
// One conversation on the screen: its stored entries, the turn that is running in it, and the rules that tie
// them together (D8, D9, D10).
//
// Sending goes in this order, and nothing else writes to the store during a turn:
//   1. the conversation is created if it is still only an id on the screen (its title is the first line);
//   2. the person's line is appended (`complete`);
//   3. the answer is appended as `pending` with no text (so a crash here leaves an entry that reads as
//      "unknown" after the next start, never as a finished answer);
//   4. the request goes out (runTurn, through useChatTurn);
//   5. when the turn is over, the answer is finished with its status, its text and its stamp.
// The finish happens even when the screen has left the conversation meanwhile (the turn was stopped by the
// switch): what arrived is saved as `stopped`. Nothing is ever sent again on its own, whatever happened.
//
// `pending` is never recovered here: the shell turns the `pending` entries of an earlier run into `unknown`
// when it starts, and the screen does it once before the first list is read (startup.ts), never after a
// turn has begun (it would mark the live entry).
//
// The entries on screen are this hook's own copy, patched as things are saved. If a save fails, the screen
// keeps the text it has and says so with a fixed sentence (the store still holds the entry as `pending`, and
// a restart reads that as unknown).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildContext, type Exchange } from '../../chat/context';
import type { RunTurnDeps } from '../../chat/runTurn';
import type { Stamp } from '../../chat/stamp';
import { isTerminal, type TurnState } from '../../chat/turn';
import { useChatTurn } from '../../chat/useChatTurn';
import {
  StoreError,
  LIMITS,
  type Conversation,
  type ConversationStore,
  type Entry,
  type EntryStatus,
  type StoreErrorCode,
} from '../../store/types';
import { toWellFormed } from '../../store/validate';
import { AUTO_ROUTE } from '../composer/useRoutes';

export interface SessionError {
  /** `undefined` is a failure that was not a StoreError: the generic sentence. */
  code: StoreErrorCode | undefined;
}

export type SessionStatus = 'loading' | 'ready' | 'failed';

export interface ChatSession {
  status: SessionStatus;
  /** Undefined while the conversation is only an id on the screen (nothing stored yet). */
  conversation: Conversation | undefined;
  entries: readonly Entry[];
  /** The turn in this conversation (idle, running, or how the last one ended). */
  live: TurnState;
  busy: boolean;
  /** The model name in use: `frapto/auto` or `route:<name>`. */
  route: string;
  error: SessionError | null;
  /** Goes up whenever something was written, so the list of conversations reads again. */
  version: number;
  /**
   * Resolves once the turn has started (true) or could not be started (false: nothing was sent; the reason
   * is in `error` or is the connection). The end of the turn is saved in the background.
   */
  send(text: string): Promise<boolean>;
  stop(): void;
  setRoute(route: string): Promise<void>;
  clearError(): void;
  reload(): void;
}

export interface SessionOptions {
  now: () => number;
  newId: () => string;
  /** A conversation that was only an id was stored (the screen selects it; its id does not change). */
  onCreated?: (id: string) => void;
}

// What a stored title may not hold (validate.ts normalizeTitle): controls, line separators, bidi marks.
const TITLE_FORBIDDEN =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** The title a first line makes: its first non-blank line, in one line of plain text, 120 code points at most. */
export function titleFrom(text: string): string {
  const line =
    toWellFormed(text)
      .split(/\r\n|[\n\r\u2028\u2029]/u)
      .find((l) => l.trim() !== '') ?? '';
  const flat = line.replace(TITLE_FORBIDDEN, ' ').replace(/\s+/gu, ' ').trim();
  return Array.from(flat).slice(0, LIMITS.titleChars).join('').trim();
}

/** The round trips of a conversation, in the form the request's context is built from. */
export function exchangesOf(entries: readonly Entry[]): Exchange[] {
  const out: Exchange[] = [];
  for (let i = 0; i + 1 < entries.length; i++) {
    const u = entries[i]!;
    const a = entries[i + 1]!;
    if (u.role === 'user' && a.role === 'answer') {
      out.push({ user: u.text, answer: a.text, status: a.status });
      i++;
    }
  }
  return out;
}

const errorOf = (e: unknown): SessionError => ({
  code: e instanceof StoreError ? e.code : undefined,
});
const isNotFound = (e: unknown): boolean => e instanceof StoreError && e.code === 'not_found';

export function entryStatusOf(s: TurnState['status']): EntryStatus {
  // `send` only settles with an ended turn; anything else is not a result.
  return isTerminal(s) ? (s as EntryStatus) : 'unknown';
}

export function useChatSession(
  store: ConversationStore,
  createDeps: () => RunTurnDeps | null,
  conversationId: string,
  opts: SessionOptions,
): ChatSession {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const createDepsRef = useRef(createDeps);
  createDepsRef.current = createDeps;
  const storeRef = useRef(store);
  storeRef.current = store;

  const [status, setStatusState] = useState<SessionStatus>('loading');
  const [conversation, setConversationState] = useState<Conversation | undefined>(undefined);
  const [entries, setEntriesState] = useState<readonly Entry[]>([]);
  const [draftRoute, setDraftRoute] = useState(AUTO_ROUTE);
  const [error, setError] = useState<SessionError | null>(null);
  const [version, setVersion] = useState(0);
  const [round, setRound] = useState(0);

  // Synchronous copies: a send reads them in the same task that changed them.
  const idRef = useRef(conversationId);
  /** Counts the visits: it moves whenever a conversation is opened (or opened again), so a send can tell it was left. */
  const visit = useRef(0);
  const statusRef = useRef<SessionStatus>('loading');
  const convRef = useRef<Conversation | undefined>(undefined);
  const entriesRef = useRef<readonly Entry[]>([]);
  const draftRouteRef = useRef(AUTO_ROUTE);
  /** Who may send: set while a send is in progress, so two cannot overlap. */
  const lock = useRef<symbol | null>(null);
  const depsBox = useRef<RunTurnDeps | null>(null);
  const alive = useRef(true);
  const bump = useCallback(() => {
    if (alive.current) setVersion((n) => n + 1);
  }, []);

  const setStatus = (s: SessionStatus) => {
    statusRef.current = s;
    setStatusState(s);
  };
  const setConversation = (c: Conversation | undefined) => {
    convRef.current = c;
    setConversationState(c);
  };
  const setEntries = (f: (e: readonly Entry[]) => readonly Entry[]) => {
    entriesRef.current = f(entriesRef.current);
    setEntriesState(entriesRef.current);
  };

  const turn = useChatTurn(() => {
    const d = depsBox.current;
    if (!d) throw new Error('no deps');
    return d;
  }, conversationId);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Open a conversation: read it (or find that it is not stored yet). A send from the old one keeps going
  // (it is stopped by useChatTurn) and saves into its own entry; nothing of it is patched in here.
  useEffect(() => {
    idRef.current = conversationId;
    visit.current += 1;
    lock.current = null;
    let cancelled = false;
    setStatus('loading');
    setConversation(undefined);
    setEntries(() => []);
    setError(null);
    void (async () => {
      try {
        const list = await storeRef.current.list();
        const found = Array.isArray(list) ? list.find((c) => c.id === conversationId) : undefined;
        const rows = found ? await storeRef.current.entries(conversationId) : [];
        if (cancelled) return;
        setConversation(found);
        setEntries(() => rows);
        setStatus('ready');
      } catch (e) {
        if (cancelled) return;
        setError(errorOf(e));
        setStatus('failed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, round]);

  const route = conversation?.route ?? draftRoute;

  const send = useCallback(
    async (raw: string): Promise<boolean> => {
      const id = idRef.current;
      const line = toWellFormed(raw);
      if (statusRef.current !== 'ready' || lock.current !== null || line.trim() === '') {
        return false;
      }
      const deps = createDepsRef.current();
      if (deps === null) return false;
      const mine = Symbol('send');
      lock.current = mine;
      const { now, newId, onCreated } = optsRef.current;
      const st = storeRef.current;
      // A send belongs to the visit it began in. If the person goes elsewhere (or goes and comes back) while the
      // store is still being written, nothing of it is shown or selected in the place they are now, and the
      // request is not sent: what was already written stays, and the answer row is closed as `stopped`.
      const visitAtStart = visit.current;
      const stillHere = () => visit.current === visitAtStart;
      turn.clear(); // the last turn's answer is in the ledger already: it is not drawn again as this turn
      setError(null);

      let answerId: string;
      let model: string;
      let history: ReturnType<typeof buildContext>['messages'];
      try {
        // 1. The conversation exists, with a title.
        let conv = convRef.current;
        if (conv === undefined) {
          conv = await st.create(
            { id, title: titleFrom(line), route: draftRouteRef.current },
            now(),
          );
          if (stillHere()) {
            setConversation(conv);
            onCreated?.(id);
          }
        } else if (conv.title === '') {
          const title = titleFrom(line);
          if (title !== '') {
            try {
              await st.rename(id, title, now());
              conv = { ...conv, title };
              if (stillHere()) setConversation(conv);
            } catch {
              // A title is a convenience: the message still goes.
            }
          }
        }
        model = conv.route;
        history = buildContext(exchangesOf(entriesRef.current), line).messages;

        // 2 and 3. The line, then the answer it is waiting for.
        const at = now();
        const user = await st.append(
          {
            id: newId(),
            conversationId: id,
            role: 'user',
            text: line,
            status: 'complete',
            createdAt: at,
          },
          at,
        );
        if (stillHere()) setEntries((e) => [...e, user]);
        const pendingAt = now();
        const answer = await st.append(
          {
            id: newId(),
            conversationId: id,
            role: 'answer',
            text: '',
            status: 'pending',
            createdAt: pendingAt,
          },
          pendingAt,
        );
        if (stillHere()) setEntries((e) => [...e, answer]);
        answerId = answer.id;
        bump();
      } catch (e) {
        if (lock.current === mine) lock.current = null;
        if (stillHere()) setError(errorOf(e));
        bump();
        return false;
      }

      // 4. The request. `send` of the hook starts synchronously; its promise ends with the turn.
      const here = stillHere();
      if (here) depsBox.current = deps;
      const ended = here ? turn.send({ model, messages: history }) : Promise.resolve(null);

      // 5. The end of the turn is saved in the background.
      void (async () => {
        const final = await ended;
        // No turn (it was left before the request went out): nothing was sent, so it ends as stopped.
        const status: EntryStatus = final === null ? 'stopped' : entryStatusOf(final.status);
        const text = final?.text ?? '';
        const stamp: Stamp | undefined = final?.stamp;
        if (stillHere()) {
          setEntries((list) =>
            list.map((x) =>
              x.id === answerId
                ? {
                    ...x,
                    text,
                    status,
                    ...(stamp && Object.keys(stamp).length > 0 ? { stamp } : {}),
                  }
                : x,
            ),
          );
        }
        if (lock.current === mine) lock.current = null;
        try {
          await st.finish(
            answerId,
            {
              text,
              status,
              ...(stamp && Object.keys(stamp).length > 0 ? { stamp } : {}),
            },
            optsRef.current.now(),
          );
        } catch (e) {
          // A conversation deleted meanwhile has nothing left to save into.
          if (!isNotFound(e) && stillHere() && alive.current) setError(errorOf(e));
        }
        bump();
      })();
      return true;
    },
    [bump, turn],
  );

  const setRoute = useCallback(
    async (next: string): Promise<void> => {
      const conv = convRef.current;
      if (conv === undefined) {
        draftRouteRef.current = next;
        setDraftRoute(next);
        return;
      }
      const id = idRef.current;
      try {
        await storeRef.current.setRoute(id, next, optsRef.current.now());
        // The conversation as it is now (a title may have been set while the route was being stored), not as
        // it was when the key was pressed.
        const cur = convRef.current;
        if (idRef.current === id && cur?.id === id) setConversation({ ...cur, route: next });
        bump();
      } catch (e) {
        if (idRef.current === id) setError(errorOf(e));
      }
    },
    [bump],
  );

  const busy = turn.state.status === 'waiting' || turn.state.status === 'streaming';

  return useMemo(
    () => ({
      status,
      conversation,
      entries,
      live: turn.state,
      busy,
      route,
      error,
      version,
      send,
      stop: turn.stop,
      setRoute,
      clearError: () => setError(null),
      reload: () => setRound((n) => n + 1),
    }),
    [
      status,
      conversation,
      entries,
      turn.state,
      turn.stop,
      busy,
      route,
      error,
      version,
      send,
      setRoute,
    ],
  );
}
