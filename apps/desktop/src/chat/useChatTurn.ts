// SPDX-License-Identifier: Apache-2.0
//
// React side of a chat turn: holds the turn state, starts `runTurn` and stops it. A turn belongs to the
// conversation it was started in and to the mounted screen: leaving either (unmounting, switching to
// another conversation) aborts the call, and whatever that call reports afterwards is not shown. The promise
// `send` returns still settles with the final state, so the caller can save what arrived (a stopped turn
// included).

import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { ChatRequest } from '@frapto/relay-client/browser';
import { runTurn, type RunTurnDeps } from './runTurn';
import { IDLE_TURN, isTerminal, turnReducer, type TurnAction, type TurnState } from './turn';

type HookAction = TurnAction | { type: 'reset' };

function reducer(s: TurnState, a: HookAction): TurnState {
  return a.type === 'reset' ? IDLE_TURN : turnReducer(s, a);
}

export interface ChatTurnHandle {
  state: TurnState;
  /** Starts a turn. Resolves with the final state; null when a turn is already running (nothing was started). */
  send: (req: ChatRequest) => Promise<TurnState | null>;
  /** Ends the wait for the answer. The relay may still finish (and bill) the call. */
  stop: () => void;
  /** Clears the state of a turn that has ended (nothing, while one is running), so the next one starts from a blank. */
  clear: () => void;
}

/**
 * `deps` may be a function: it is asked once per `send`, so what it returns (the relay address and the token
 * in it) is the connection as it is at that moment, not as it was when the screen was drawn.
 */
export function useChatTurn(
  deps: RunTurnDeps | (() => RunTurnDeps),
  conversationId: string,
): ChatTurnHandle {
  const [state, dispatch] = useReducer(reducer, IDLE_TURN);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  /** The turn on screen: its abort controller. Null when none is running or it was left. */
  const current = useRef<AbortController | null>(null);

  useEffect(() => {
    dispatch({ type: 'reset' });
    return () => {
      current.current?.abort();
      current.current = null;
    };
  }, [conversationId]);

  const send = useCallback(async (req: ChatRequest): Promise<TurnState | null> => {
    if (current.current !== null) return null;
    const d = typeof depsRef.current === 'function' ? depsRef.current() : depsRef.current;
    const ctrl = new AbortController();
    current.current = ctrl;
    // The same fold the screen's reducer does, kept here so the caller gets the final state even after the
    // screen left the turn.
    let local = turnReducer(IDLE_TURN, { type: 'send' });
    dispatch({ type: 'send' });
    const apply = (a: TurnAction) => {
      local = turnReducer(local, a);
      if (current.current === ctrl) dispatch(a);
    };
    try {
      await runTurn(req, ctrl.signal, d, apply);
    } catch (e) {
      // `runTurn` reports its own failures as states; if it still throws (its dependencies could not even be
      // made), the turn ends as a failed one, and the screen is not left waiting or locked.
      apply({ type: 'error', error: e });
    } finally {
      if (current.current === ctrl) current.current = null;
    }
    return isTerminal(local.status) ? local : turnReducer(local, { type: 'stop' });
  }, []);

  const stop = useCallback(() => {
    current.current?.abort();
  }, []);

  const clear = useCallback(() => {
    if (current.current === null) dispatch({ type: 'reset' });
  }, []);

  return { state, send, stop, clear };
}
