// SPDX-License-Identifier: Apache-2.0
//
// Shared by the driver and hook tests: a scripted backend and the real display path, with no clock and
// no timers (a sync scheduler, a constant `now`).

import { createDisplayStream, createRedactor } from '@frapto/agent-core/browser';
import type { ChatBackend, ChatEvent, ChatRequest } from '@frapto/relay-client/browser';
import type { RunTurnDeps } from './runTurn';
import { turnReducer, type TurnAction, type TurnState, IDLE_TURN } from './turn';

export const TOKEN = 'tok-ZZZZ-1234-abcdEFGH';

export const REQ: ChatRequest = {
  model: 'frapto/auto',
  messages: [{ role: 'user', content: 'hi' }],
};

export type Step = ChatEvent | Error | { throws: unknown } | { hang: true } | { abortable: true };

export interface ScriptedBackend extends ChatBackend {
  calls: number;
  /** How many steps were pulled out of the script (a step not pulled was never read). */
  pulled: number;
  signals: AbortSignal[];
  requests: ChatRequest[];
}

/** A backend that plays `steps` in order; an Error step throws; `{ abortable }` waits for the abort and throws an AbortError. */
export function scripted(steps: Step[]): ScriptedBackend {
  const b: ScriptedBackend = {
    calls: 0,
    pulled: 0,
    signals: [],
    requests: [],
    stream(req, signal) {
      b.calls++;
      b.signals.push(signal);
      b.requests.push(req);
      return (async function* () {
        for (const s of steps) {
          b.pulled++;
          if (s instanceof Error) throw s;
          if ('throws' in s) throw s.throws;
          if ('hang' in s) {
            await new Promise<never>(() => {});
            continue;
          }
          if ('abortable' in s) {
            await new Promise<void>((r) => {
              if (signal.aborted) r();
              else signal.addEventListener('abort', () => r(), { once: true });
            });
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          yield s;
        }
      })();
    },
  };
  return b;
}

export const text = (delta: string): ChatEvent => ({ type: 'text', delta });

export const done = (over: Partial<Extract<ChatEvent, { type: 'done' }>> = {}): ChatEvent => ({
  type: 'done',
  finishReason: 'stop',
  toolCalls: [],
  partial: false,
  ...over,
});

export function depsFor(backend: ChatBackend, over: Partial<RunTurnDeps> = {}): RunTurnDeps {
  return {
    backend,
    display: () => createDisplayStream(createRedactor([TOKEN])),
    now: () => 0,
    scheduleFlush: (f) => {
      f();
      return () => {};
    },
    ...over,
  };
}

export function fold(actions: TurnAction[], from: TurnState = IDLE_TURN): TurnState {
  return actions.reduce(turnReducer, turnReducer(from, { type: 'send' }));
}
