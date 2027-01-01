// SPDX-License-Identifier: Apache-2.0
import { AssistantPanel, type AssistantPanelProps } from '../../features/assistant/AssistantPanel';

/** The place the assistant mounts in the shell's right panel. */
export function AssistantSlot(p: AssistantPanelProps) {
  return (
    <div className="app-assistant__slot" data-testid="assistant-slot">
      <AssistantPanel {...p} />
    </div>
  );
}
