// SPDX-License-Identifier: Apache-2.0

/** The stamp that says who wrote something: a diamond and the word. Colour only repeats it. */
export function Provenance({ label, id }: { label: string; id?: string }) {
  return (
    <span className="fr-provenance">
      <svg
        className="fr-provenance__mark"
        width="12"
        height="12"
        viewBox="0 0 12 12"
        data-shape="diamond"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M6 .75L11.25 6 6 11.25.75 6z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path d="M6 3.4L8.6 6 6 8.6 3.4 6z" fill="currentColor" />
      </svg>
      <span id={id} className="fr-provenance__word">
        {label}
      </span>
    </span>
  );
}
