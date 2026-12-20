// SPDX-License-Identifier: Apache-2.0
export type TickKind = 'ok' | 'fallback' | 'failed';

/**
 * One request on the recent-requests strip. Shape carries the result:
 * a plain bar (served), a bar that forks at the tip (served after a fallback),
 * a bar capped with a cross (failed).
 */
export function Tick(p: { kind: TickKind; label: string }) {
  return (
    <span className="fr-tick" data-kind={p.kind} role="img" aria-label={p.label} title={p.label}>
      <svg width="10" height="22" viewBox="0 0 10 22" data-shape={p.kind} aria-hidden="true">
        {p.kind === 'ok' && <path d="M5 3v18" stroke="currentColor" strokeWidth="2" />}
        {p.kind === 'fallback' && (
          <>
            <path d="M5 21V10M5 10L1.5 3M5 10l3.5-7" stroke="currentColor" strokeWidth="1.75" />
          </>
        )}
        {p.kind === 'failed' && (
          <>
            <path d="M5 21V9" stroke="currentColor" strokeWidth="2" />
            <path
              d="M1.75 1.75l6.5 6.5M8.25 1.75l-6.5 6.5"
              stroke="currentColor"
              strokeWidth="1.75"
            />
          </>
        )}
      </svg>
    </span>
  );
}
