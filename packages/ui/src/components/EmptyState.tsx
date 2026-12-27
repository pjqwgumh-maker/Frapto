// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';

/** An empty screen is an invitation: an open jack, a sentence, the next action. */
export function EmptyState(p: { title: string; body: string; action?: ReactNode; rule?: boolean }) {
  return (
    <section className="fr-empty" data-rule={p.rule === false ? 'none' : undefined}>
      <svg width="56" height="28" viewBox="0 0 56 28" aria-hidden="true" focusable="false">
        <path
          d="M1 14h14"
          stroke="var(--control-border)"
          strokeWidth="1.75"
          strokeDasharray="3 3"
        />
        <circle cx="24" cy="14" r="6.5" fill="none" stroke="var(--ink)" strokeWidth="1.75" />
        <circle cx="24" cy="14" r="2" fill="var(--ink)" />
        <path d="M33 14h22" stroke="var(--line)" strokeWidth="1.75" />
      </svg>
      <h2 className="fr-empty__title">{p.title}</h2>
      <p className="fr-empty__body">{p.body}</p>
      {p.action && <div className="fr-empty__action">{p.action}</div>}
    </section>
  );
}
