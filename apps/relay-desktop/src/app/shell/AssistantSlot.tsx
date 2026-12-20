// SPDX-License-Identifier: Apache-2.0

/**
 * The place the AI assistant will mount in Phase 2b. It is empty on purpose:
 * Phase 2a-2 ships the frame and the open / close behaviour only.
 */
export function AssistantSlot() {
  return <div className="app-assistant__slot" data-testid="assistant-slot" />;
}
