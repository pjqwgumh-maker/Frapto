// SPDX-License-Identifier: Apache-2.0
import { useId, type ReactNode } from 'react';
import { Provenance } from './Provenance';

/**
 * A call slip for anything the model wrote. The punched edge on the left says
 * "from here on it is the model speaking"; the right edge is square, there is
 * no shadow. Relay's own facts (lamps, logs, diffs) never sit in a slip.
 * `label` is the stamped word (already translated) and the accessible name.
 */
export function Slip({
  speaker,
  label,
  children,
}: {
  speaker: 'assistant' | 'proposal';
  label: string;
  children: ReactNode;
}) {
  const stamp = useId();
  return (
    <article className="fr-slip" data-speaker={speaker} aria-labelledby={stamp}>
      <header className="fr-slip__head">
        <Provenance label={label} id={stamp} />
      </header>
      <div className="fr-slip__body">{children}</div>
    </article>
  );
}
