// SPDX-License-Identifier: Apache-2.0
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

/**
 * Whether first-run setup is under way, and whether the user waved the key step through.
 * Memory only, never written to storage. It lives above the router (like the route draft)
 * so leaving the dashboard for /test or Providers and coming back does not lose it.
 */
export interface SetupState {
  active: boolean;
  keySkipped: boolean;
}
type Store = [SetupState, (s: Partial<SetupState>) => void];

const idle: SetupState = { active: false, keySkipped: false };
const StoreContext = createContext<Store | null>(null);

export function SetupStoreProvider({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<SetupState>(idle);
  const value = useMemo<Store>(() => [st, (p) => setSt((cur) => ({ ...cur, ...p }))], [st]);
  if (useContext(StoreContext)) return <>{children}</>;
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

/** The shared store when there is one, otherwise the caller's own (a lone screen in a test). */
export function useSetupState(): Store {
  const [own, setOwn] = useState<SetupState>(idle);
  return useContext(StoreContext) ?? [own, (p) => setOwn((cur) => ({ ...cur, ...p }))];
}
