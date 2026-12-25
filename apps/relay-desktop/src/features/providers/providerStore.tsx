// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import {
  createContext,
  useContext,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { KeyRef, ProviderType } from './providerTypes';

/** What the person typed into the provider form (no key values: only references by name). */
export interface ProviderFields {
  id: string;
  type: ProviderType;
  baseUrl: string;
  refs: KeyRef[];
}

/**
 * The providers screen's form, kept above the connection gate (like the route and settings
 * drafts) so a notice swapping the screen out does not throw away what was typed. In memory only.
 */
export interface ProviderDraft {
  /** The form is open (null: the list is shown). */
  open: { key: string; editing?: Schemas['ProviderView']; etag?: string } | null;
  /** What the form held when it was last left; null until it has been opened. */
  fields: ProviderFields | null;
  /** The fields differ from what the server held when the form was opened or last saved. */
  dirty: boolean;
}

export const freshProviderDraft = (): ProviderDraft => ({ open: null, fields: null, dirty: false });

type Store = [ProviderDraft, Dispatch<SetStateAction<ProviderDraft>>];
const StoreContext = createContext<Store | null>(null);

export function ProviderStoreProvider({ children }: { children: ReactNode }) {
  const [st, setSt] = useState<ProviderDraft>(freshProviderDraft);
  const value = useMemo<Store>(() => [st, setSt], [st]);
  if (useContext(StoreContext)) return <>{children}</>;
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

/** The shared draft when there is a provider above, otherwise the caller's own. */
export function useProviderDraft(): Store {
  const own = useState<ProviderDraft>(freshProviderDraft);
  return useContext(StoreContext) ?? own;
}

export const providerDraftIsDirty = (d: ProviderDraft): boolean => d.open !== null && d.dirty;
