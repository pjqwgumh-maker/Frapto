// SPDX-License-Identifier: Apache-2.0
import { CordTerminalIcon } from '@frapto/ui';
import type { ReactNode } from 'react';

/**
 * The full-screen frame for "no connection" states: a cord coming in from the
 * left edge of the window and ending in a plug, with the explanation under it.
 * A dashed cord is unplugged (nothing answered); a solid one is plugged in but
 * refused (the token). The words carry the state; the line is the picture.
 */
export function GateFrame(p: { cord: 'open' | 'refused'; children: ReactNode }) {
  return (
    <main className="app-gate" id="main" tabIndex={-1}>
      <div className="app-gate__plug" data-cord={p.cord} aria-hidden="true">
        <span className="app-gate__wire" />
        <CordTerminalIcon size={40} />
      </div>
      <div className="app-gate__inner">{p.children}</div>
    </main>
  );
}
