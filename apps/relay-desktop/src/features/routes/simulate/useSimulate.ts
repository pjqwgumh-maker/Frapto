// SPDX-License-Identifier: Apache-2.0
import type { AdminClient } from '@frapto/api-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEditorState } from '../editorStore';
import { MAX_NAME_CHARS, isSafeText, planReplay, type Plan } from './plan';
import { simulateErrorType, type SimulateErrorType } from './errors';
import { stepMsFor, type Scheduler } from './scheduler';

/**
 * The only call this layer can make. `simulateRoute` is a dry run: the relay works out the order a
 * request would be tried in and sends nothing upstream and changes nothing. Any other method is not
 * in the type, and a test reads the source to keep it so.
 */
export { SIMULATE_ERROR_I18N, simulateErrorType, type SimulateErrorType } from './errors';

export type SimulateClient = Pick<AdminClient, 'simulateRoute'>;

export type SimulateState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'playing'; lit: number; plan: Plan }
  | { kind: 'done'; plan: Plan }
  | { kind: 'error'; type: SimulateErrorType }
  /**
   * The route has edits that are not saved. The relay only knows the saved order, so `plan` is that
   * order, and it is not replayed on the board (which shows the draft): the screen says so.
   */
  | { kind: 'stale_unsaved'; plan: Plan };

const IDLE: SimulateState = { kind: 'idle' };

/** A route name or model to ask about: text without control or bidi characters, of a sane length. */
function validTarget(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && v.length <= MAX_NAME_CHARS && isSafeText(v);
}

export interface SimulateDeps {
  /** Null while there is no connection. */
  client: SimulateClient | null;
  scheduler: Scheduler;
  /** `prefers-reduced-motion`: show the result at once, light nothing in turn. */
  reduced: boolean;
  /**
   * What the relay's config was when the screen last read it (its ETag). An answer is about one
   * version of it: when this changes (another window or the CLI edited the file, the relay
   * reloaded, a route was changed in place) the old answer is dropped, in the same render.
   */
  basis?: string;
}

/**
 * A dry run of one route and its replay. `run()` asks the relay (no upstream call, nothing
 * changes), turns the answer into a plan, and lights one step per scheduler tick. An answer that
 * comes back after a newer run, a change of route or connection, or unmount is ignored (every
 * run takes a generation number and checks it on return), and timers and requests are cancelled at
 * the same moments. Errors are fixed codes.
 *
 * `run(model)` may be passed any model the router resolves; with no argument it asks about `name`.
 * Do not hand `run` straight to an event handler: the event would be read as the model (and
 * refused).
 */
export function useSimulate(name: string, deps: SimulateDeps) {
  const { client, scheduler, reduced, basis } = deps;
  const [editor] = useEditorState();
  // Unsaved work on this route: a reorder, or a save that was refused and waits for the user.
  const unsaved = editor.name === name && (editor.edits !== null || editor.status === 'conflict');

  // What the answer belongs to. A new scope (another route, connection, config version or clock) hides the old state
  // at once, in the same render, and the effect below cancels what was running.
  const scope = useMemo(() => ({}), [name, client, scheduler, basis]);
  const [held, setHeld] = useState<{ scope: object; state: SimulateState }>({
    scope,
    state: IDLE,
  });
  const state = held.scope === scope ? held.state : IDLE;

  const gen = useRef(0);
  const cancelTimer = useRef<(() => void) | null>(null);
  const abort = useRef<AbortController | null>(null);
  const latest = useRef({ name, client, scheduler, reduced, unsaved, scope });
  latest.current = { name, client, scheduler, reduced, unsaved, scope };

  const put = useCallback((sc: object, s: SimulateState) => setHeld({ scope: sc, state: s }), []);

  /** Invalidates every run in flight: its answer, its request and its timer. */
  const halt = useCallback(() => {
    gen.current++;
    cancelTimer.current?.();
    cancelTimer.current = null;
    abort.current?.abort();
    abort.current = null;
  }, []);

  useEffect(() => halt, [scope, halt]);

  const run = useCallback(
    async (model?: string): Promise<void> => {
      const cur = latest.current;
      halt();
      const my = gen.current;
      const sc = cur.scope;
      const asked = model === undefined ? cur.name : model;
      if (!validTarget(asked)) return put(sc, { kind: 'error', type: 'invalid_input' });
      if (!cur.client) return put(sc, { kind: 'error', type: 'unreachable' });
      put(sc, { kind: 'loading' });
      const ac = new AbortController();
      abort.current = ac;
      let answer: Awaited<ReturnType<SimulateClient['simulateRoute']>>;
      try {
        answer = await cur.client.simulateRoute(asked, { signal: ac.signal });
      } catch (e) {
        if (gen.current !== my) return;
        return put(sc, { kind: 'error', type: simulateErrorType(e) });
      }
      if (gen.current !== my) return;
      abort.current = null;
      const plan = planReplay(answer);
      if (plan.malformed) return put(sc, { kind: 'error', type: 'unexpected' });
      const now = latest.current;
      if (now.unsaved) return put(sc, { kind: 'stale_unsaved', plan });
      const n = plan.steps.length;
      if (now.reduced || n === 0) return put(sc, { kind: 'done', plan });
      put(sc, { kind: 'playing', lit: 0, plan });
      const stepMs = stepMsFor(n);
      const tick = (lit: number) => {
        cancelTimer.current = cur.scheduler.after(stepMs, () => {
          if (gen.current !== my) return;
          cancelTimer.current = null;
          const next = lit + 1;
          if (next >= n) return put(sc, { kind: 'done', plan });
          put(sc, { kind: 'playing', lit: next, plan });
          tick(next);
        });
      };
      tick(0);
    },
    [halt, put],
  );

  const reset = useCallback(() => {
    halt();
    put(latest.current.scope, IDLE);
  }, [halt, put]);

  // Reduced motion turned on during a replay: show where it ends.
  useEffect(() => {
    if (!reduced) return;
    cancelTimer.current?.();
    cancelTimer.current = null;
    setHeld((h) =>
      h.state.kind === 'playing'
        ? { scope: h.scope, state: { kind: 'done', plan: h.state.plan } }
        : h,
    );
  }, [reduced]);

  // Edits appear: what is on the board is no longer what the relay knows. They go away (saved,
  // discarded): the earlier answer is about an order that may not exist any more.
  useEffect(() => {
    if (unsaved) {
      cancelTimer.current?.();
      cancelTimer.current = null;
      setHeld((h) =>
        h.state.kind === 'playing' || h.state.kind === 'done'
          ? { scope: h.scope, state: { kind: 'stale_unsaved', plan: h.state.plan } }
          : h,
      );
      return;
    }
    halt();
    setHeld((h) => (h.state.kind === 'idle' ? h : { scope: h.scope, state: IDLE }));
  }, [unsaved, halt]);

  return { run, reset, state, unsaved };
}
