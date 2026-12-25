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
import type { EditorMode } from './tomlCheck';

type Problem = Schemas['Problem'];

/** The file as the editor last read it. */
export interface ConfigBase {
  text: string;
  etag: string;
  /** The relay flagged the file: it holds credential-looking literals. */
  hasLiterals: boolean;
}

/** What the server holds now, set aside until the user decides. */
export interface ConfigConflict {
  text: string;
  etag: string;
}

/**
 * The editor's whole state. It lives in memory only (never in storage, never
 * in the query cache): the text may hold a key someone pasted. It sits above
 * the connection gate, which swaps the screen out when the token is refused;
 * a draft kept in the screen would be thrown away with it.
 */
export interface ConfigDraft {
  base: ConfigBase | null;
  mode: EditorMode;
  /** The TOML being edited. null while it is untouched (it is the base's text). */
  toml: string | null;
  /**
   * The JSON being edited. `seed` is what the mode switch produced from the TOML (to tell whether
   * the JSON itself was edited); `origin` is the JSON that matches the saved file (null when the
   * file cannot be read as TOML), so the text differs from it exactly when there is something to save.
   */
  json: { text: string; seed: string; origin: string | null } | null;
  status: 'idle' | 'saving' | 'conflict' | 'error';
  /** "Keep my text" is on its way: the comparison stays open and busy. */
  resolving: boolean;
  conflict: ConfigConflict | null;
  /** Problems the relay refused the last save with (422). */
  refused: Problem[];
  error: AdminApiError | null;
  /** A save's answer was lost and the file could not be checked afterwards. */
  unknownOutcome: boolean;
}

export const freshDraft = (): ConfigDraft => ({
  base: null,
  mode: 'toml',
  toml: null,
  json: null,
  status: 'idle',
  resolving: false,
  conflict: null,
  refused: [],
  error: null,
  unknownOutcome: false,
});

type Store = [ConfigDraft, Dispatch<SetStateAction<ConfigDraft>>];
const StoreContext = createContext<Store | null>(null);

export function ConfigStoreProvider({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<ConfigDraft>(freshDraft);
  const value = useMemo<Store>(() => [st, setSt], [st]);
  if (useContext(StoreContext)) return <>{children}</>;
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

/** The shared draft when there is a provider above, otherwise the caller's own. */
export function useConfigDraft(): Store {
  const own = useState<ConfigDraft>(freshDraft);
  return useContext(StoreContext) ?? own;
}

/** True when the user has text that is not saved. Used by the shell to keep the screen's draft visible. */
export function configDraftIsDirty(d: ConfigDraft): boolean {
  if (!d.base) return false;
  if (d.mode === 'toml') return d.toml !== null && d.toml !== d.base.text;
  return d.json !== null && d.json.text !== d.json.origin;
}
