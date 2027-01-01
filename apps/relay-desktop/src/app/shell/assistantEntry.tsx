// SPDX-License-Identifier: Apache-2.0
import { createContext, useContext } from 'react';
import type { PackScope } from '../../features/assistant/context/pack';

/**
 * A screen's "ask about this": the question to put in front of the assistant and what the context
 * is about. It opens the panel and goes as far as the review step (what would leave, read by the
 * person); it never sends. The question is fixed text from the screen, never the relay's own words.
 */
export interface AssistantRequest {
  question: string;
  scope: PackScope;
}

export const AssistantEntryContext = createContext<((r: AssistantRequest) => void) | null>(null);

/** Null where there is no assistant to open (the entry button is then not drawn). */
export function useOpenAssistant(): ((r: AssistantRequest) => void) | null {
  return useContext(AssistantEntryContext);
}
