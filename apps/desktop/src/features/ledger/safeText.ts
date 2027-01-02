// SPDX-License-Identifier: Apache-2.0
//
// The ledger does not rely on its caller having cleaned the text. What the turn driver hands over has been
// through the display stream already; what comes out of the store may be an old row, or written by another
// version. So the same cleaning runs once more on the way to the screen: control characters, escape
// sequences and bidirectional overrides removed, secret-like strings masked. It is the display layer's own
// function (`@frapto/agent-core/browser`), and it is idempotent, so text that was clean is unchanged.
// The relay token is not known here; the driver has masked that one.

import { createDisplay, createRedactor } from '@frapto/agent-core/browser';

const display = createDisplay(createRedactor([]));

/** Cleaned text for the screen (whole text, not a stream). */
export function safeText(text: string): string {
  return display.render(text);
}
