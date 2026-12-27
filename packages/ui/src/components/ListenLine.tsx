// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';
import { Mono } from './Mono';

/**
 * The line monitor: what is about to be sent, counted, before anything leaves.
 * Numbers and short sentences only. Actions go in `children`.
 */
export function ListenLine({
  items,
  label,
  children,
}: {
  items: { label: string; value: string }[];
  label?: string;
  children?: ReactNode;
}) {
  return (
    <div className="fr-listen" role="group" aria-label={label}>
      <ul className="fr-listen__items">
        {items.map((it) => (
          <li key={it.label}>
            <span className="fr-listen__label">{it.label}</span>
            <Mono className="fr-listen__value">{it.value}</Mono>
          </li>
        ))}
      </ul>
      {children !== undefined && <div className="fr-listen__actions">{children}</div>}
    </div>
  );
}
