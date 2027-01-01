// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { type AssistantRequest, useOpenAssistant } from './assistantEntry';

/**
 * "Ask the assistant about this", for a screen. It opens the panel with a fixed question and
 * stops at the review step (what would be sent); it never sends, and is not drawn where there is
 * no assistant. It is a quiet action by default: the screen's own way out stays the first one.
 */
export function AskAssistant(
  p: AssistantRequest & { label: string; variant?: 'secondary' | 'quiet' },
) {
  const open = useOpenAssistant();
  if (!open) return null;
  return (
    <Button
      variant={p.variant ?? 'quiet'}
      onClick={() => open({ question: p.question, scope: p.scope })}
    >
      {p.label}
    </Button>
  );
}
