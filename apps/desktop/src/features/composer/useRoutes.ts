// SPDX-License-Identifier: Apache-2.0
//
// The routes the relay offers, for the route picker. The answer comes from the relay (peer text): a name is
// used only when it has the form the plan allows (D7), an entry that is not plain data is skipped, and
// nothing of an error is kept. The real GET /admin/v1/routes does NOT send `category` for a chat route (the
// list is the file as written, and the default is applied only when the config is loaded), so a missing
// category means "chat"; only a route that says it is something else is left out.

import type { AdminClient } from '@frapto/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ownValue } from '../../chat/safeRead';
import { NAME_PATTERN } from '../../chat/stamp';

/** The route that lets the relay choose (its `defaults.chat`). */
export const AUTO_ROUTE = 'frapto/auto';
/** What the chat call's `model` is for a route of the relay. */
export const routeModel = (name: string): string => `route:${name}`;

/**
 * A route name can be offered when it has the plan's form (D7) AND `route:<name>` has it too: that is the
 * value a conversation stores, and the store takes no more than 80 characters. (The plan's 80 is for the
 * name alone; with the prefix the longest name that can be chosen is 74.)
 */
export const isOfferable = (name: string): boolean =>
  NAME_PATTERN.test(name) && NAME_PATTERN.test(routeModel(name));

/** No more than this many routes are offered (a hostile relay cannot make the list unbounded). */
export const MAX_ROUTES = 200;

/**
 * The names of the chat routes in a GET /routes body, in the relay's order, or undefined when the body is
 * not `{ routes: [...] }` at all (a failure, not "no routes").
 */
export function parseRoutes(body: unknown): string[] | undefined {
  const list = ownValue(body, 'routes');
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= MAX_ROUTES) break;
    const name = ownValue(item, 'name');
    if (typeof name !== 'string' || !isOfferable(name) || seen.has(name)) continue;
    const category = ownValue(item, 'category');
    if (category !== undefined && category !== 'chat') continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export type RoutesStatus = 'loading' | 'ready' | 'failed';

export interface RoutesState {
  routes: string[];
  status: RoutesStatus;
  /** Read the list again. What is shown stays until the new answer is in. */
  reload(): void;
}

export function useRoutes(client: Pick<AdminClient, 'listRoutes'> | null): RoutesState {
  const [state, setState] = useState<{ routes: string[]; status: RoutesStatus }>({
    routes: [],
    status: 'loading',
  });
  const [round, setRound] = useState(0);
  const lastClient = useRef(client);

  useEffect(() => {
    if (lastClient.current !== client) {
      lastClient.current = client;
      // Another relay: nothing of the old one's list is shown.
      setState({ routes: [], status: 'loading' });
    }
    if (client === null) return;
    const ctrl = new AbortController();
    client.listRoutes({ signal: ctrl.signal }).then(
      (body) => {
        if (ctrl.signal.aborted) return;
        const routes = parseRoutes(body);
        setState((s) =>
          routes === undefined
            ? { routes: s.routes, status: 'failed' }
            : { routes, status: 'ready' },
        );
      },
      () => {
        // The error is dropped: its text is the relay's, and nothing here needs it.
        if (!ctrl.signal.aborted) setState((s) => ({ routes: s.routes, status: 'failed' }));
      },
    );
    return () => ctrl.abort();
  }, [client, round]);

  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { ...state, reload };
}
