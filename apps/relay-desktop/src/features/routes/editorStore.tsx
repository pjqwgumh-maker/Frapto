// SPDX-License-Identifier: Apache-2.0
import type { AdminApiError, Schemas } from '@frapto/api-client';
import {
  createContext,
  useContext,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';

type Route = Schemas['Route'];
type Target = Schemas['Target'];

/** What the server holds now, set aside until the user decides. `theirs` is null when the route is gone. */
export interface Conflict {
  theirs: Route | null;
  etag: string | null;
}

export interface Internal {
  name: string;
  /** The version the draft was started from. Present while there are edits. */
  pin: { route: Route; etag: string } | null;
  edits: Target[] | null;
  status: 'idle' | 'saving' | 'conflict' | 'error';
  /** "Keep mine" is on its way: the comparison stays open and busy until it is answered. */
  resolving: boolean;
  conflict: Conflict | null;
  problems: { byIndex: Map<number, string[]>; general: string[] };
  error: AdminApiError | null;
  unknownOutcome: boolean;
}

export const noProblems = () => ({ byIndex: new Map<number, string[]>(), general: [] as string[] });
export const fresh = (name: string): Internal => ({
  name,
  pin: null,
  edits: null,
  status: 'idle',
  resolving: false,
  conflict: null,
  problems: noProblems(),
  error: null,
  unknownOutcome: false,
});

type Store = [Internal, Dispatch<SetStateAction<Internal>>];
const StoreContext = createContext<Store | null>(null);

/**
 * Holds the draft above the connection gate. The gate swaps the whole screen
 * for a notice when the token is refused or the user reconnects; edits kept
 * in the screen would be thrown away with it.
 */
export function EditorStoreProvider({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<Internal>(() => fresh(''));
  const value = useMemo<Store>(() => [st, setSt], [st]);
  // Already inside a store (the app's, above the gate): use that one.
  if (useContext(StoreContext)) return <>{children}</>;
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

/** The editor's state: the shared store when there is one, otherwise the screen's own. */
export function useEditorState(): Store {
  const own = useState<Internal>(() => fresh(''));
  return useContext(StoreContext) ?? own;
}

/** The route that has unsaved work, if any: it stays on screen until the user decides. */
export function useHeldRoute(): string | null {
  const [st] = useEditorState();
  return st.pin !== null || st.status === 'conflict' ? st.name : null;
}
