// SPDX-License-Identifier: Apache-2.0

export type SimMarkKind = 'first' | 'try' | 'skipped';

/**
 * The shape that goes with a replay word, so a state is never a colour alone: a triangle for where a
 * request goes first, a filled dot for an attempt that would be made, and a circle with a slash for
 * one that is held back. Decorative; the words beside it carry the meaning.
 */
export function SimMark(p: { kind: SimMarkKind; size?: number }) {
  const s = p.size ?? 14;
  return (
    <svg
      className="sim-mark"
      width={s}
      height={s}
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-shape={p.kind}
    >
      {p.kind === 'first' && <path d="M3 1.75L12 7 3 12.25z" fill="currentColor" />}
      {p.kind === 'try' && <circle cx="7" cy="7" r="4.5" fill="currentColor" />}
      {p.kind === 'skipped' && (
        <>
          <circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M3.4 10.6l7.2-7.2" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
    </svg>
  );
}

/** An empty plug: nothing is connected, so nothing is sent. The dry-run line's mark. */
export function DryMark() {
  return (
    <svg
      className="sim-mark"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-shape="dry"
    >
      <rect
        x="3.25"
        y="1.75"
        width="7.5"
        height="10.5"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M5.5 5h3" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
