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
import type { HandoverFlag, HandoverPlan } from './handover';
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
 * Where a draft came from when it was not typed: a proposal the assistant made. It is shown as a
 * notice on the editor until the draft is saved or discarded, with what to check before saving.
 */
export interface DraftSource {
  kind: 'assistant';
  flags: HandoverFlag[];
  /** The saved file had comments that this draft does not keep. */
  dropsComments: boolean;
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
  /** Set only by `proposeDraft`. Cleared by save, discard and by taking the server's file. */
  source: DraftSource | null;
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
  source: null,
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

/** A save is on its way or a conflict is being settled: the draft must not be swapped under it. */
export function configDraftIsBusy(d: ConfigDraft): boolean {
  return d.status === 'saving' || d.status === 'conflict' || d.resolving;
}

/**
 * A proposal from the assistant becomes the whole draft, TOML mode, on the file it was planned
 * against (its ETag is the one a save sends as If-Match). This is the only place a proposal gets
 * into the editor, and it only sets text: no request is made. Whatever was there before (unsaved
 * edits too) is replaced, so the caller asks first when `configDraftIsDirty` says there are some.
 */
export function proposeDraft(
  d: ConfigDraft,
  file: ConfigBase,
  plan: Pick<HandoverPlan, 'text' | 'flags' | 'dropsComments'>,
): ConfigDraft {
  if (configDraftIsBusy(d)) return d;
  return {
    ...freshDraft(),
    base: { text: file.text, etag: file.etag, hasLiterals: file.hasLiterals },
    toml: plan.text === file.text ? null : plan.text,
    source: { kind: 'assistant', flags: plan.flags, dropsComments: plan.dropsComments },
  };
}
