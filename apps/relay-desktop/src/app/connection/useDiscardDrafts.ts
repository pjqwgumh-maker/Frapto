// SPDX-License-Identifier: Apache-2.0
import { useCallback } from 'react';
import { freshDraft, useConfigDraft } from '../../features/config/configStore';
import { freshProviderDraft, useProviderDraft } from '../../features/providers/providerStore';
import { fresh, useEditorState } from '../../features/routes/editorStore';

/**
 * Drops every unsaved edit held above the connection gate (route order, settings text,
 * the provider form). Drafts belong to the relay they were read from: when the person
 * points the app at a different relay they must not be saved over that one's files.
 */
export function useDiscardDrafts(): () => void {
  const [, setRoute] = useEditorState();
  const [, setConfig] = useConfigDraft();
  const [, setProvider] = useProviderDraft();
  return useCallback(() => {
    setRoute(fresh(''));
    setConfig(freshDraft());
    setProvider(freshProviderDraft());
  }, [setRoute, setConfig, setProvider]);
}
