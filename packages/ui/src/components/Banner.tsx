// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';

export type BannerTone = 'info' | 'warn' | 'error';

function Glyph({ tone }: { tone: BannerTone }) {
  return (
    <svg
      className="fr-banner__glyph"
      width="18"
      height="18"
      viewBox="0 0 18 18"
      data-shape={tone}
      aria-hidden="true"
      focusable="false"
    >
      {tone === 'info' && (
        <>
          <circle cx="9" cy="9" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M9 8v4.5M9 5v1.25" stroke="currentColor" strokeWidth="1.75" />
        </>
      )}
      {tone === 'warn' && (
        <>
          <path d="M9 2L16.5 15.5h-15z" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M9 7v4M9 12.5v1" stroke="currentColor" strokeWidth="1.75" />
        </>
      )}
      {tone === 'error' && (
        <>
          <circle cx="9" cy="9" r="7.25" fill="currentColor" />
          <path d="M6 6l6 6M12 6l-6 6" stroke="var(--on-lamp-red)" strokeWidth="1.75" />
        </>
      )}
    </svg>
  );
}

/**
 * An inline notice. Errors are announced at once (alert); the rest politely (status).
 * `silent` is for a notice about something that is already spoken elsewhere (the app's one
 * announcer says when the connection is lost): it keeps its text and drops the live role, so the
 * same change is not read twice. Errors cannot be silenced.
 */
export function Banner(p: {
  tone: BannerTone;
  /** Not a live region. Ignored for errors. */
  silent?: boolean;
  title: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      className="fr-banner"
      data-tone={p.tone}
      role={p.tone === 'error' ? 'alert' : p.silent ? undefined : 'status'}
    >
      <Glyph tone={p.tone} />
      <div className="fr-banner__body">
        <p className="fr-banner__title">{p.title}</p>
        {p.children && <div className="fr-banner__text">{p.children}</div>}
      </div>
      {p.actions && <div className="fr-banner__actions">{p.actions}</div>}
    </div>
  );
}
