// SPDX-License-Identifier: Apache-2.0
import { useId, type ReactNode } from 'react';

export type FieldAria = { 'aria-describedby'?: string; 'aria-invalid'?: true };

/**
 * Label + control + hint + error. The control is rendered by the caller so
 * Field fits input, select, textarea. The error carries a cross shape and
 * words; red is only a third signal.
 */
export function Field(p: {
  label: string;
  hint?: string;
  error?: string;
  children: (id: string, aria: FieldAria) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const described = [p.hint ? hintId : null, p.error ? errorId : null].filter(Boolean).join(' ');
  const aria: FieldAria = {};
  if (described) aria['aria-describedby'] = described;
  if (p.error) aria['aria-invalid'] = true;
  return (
    <div className="fr-field" data-invalid={p.error ? 'true' : undefined}>
      <label className="fr-field__label" htmlFor={id}>
        {p.label}
      </label>
      {p.children(id, aria)}
      {p.hint && (
        <p className="fr-field__hint" id={hintId}>
          {p.hint}
        </p>
      )}
      {p.error && (
        <p className="fr-field__error" id={errorId}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
            <circle cx="7" cy="7" r="6" fill="currentColor" />
            <path
              d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5"
              stroke="var(--on-lamp-red)"
              strokeWidth="1.5"
            />
          </svg>
          {p.error}
        </p>
      )}
    </div>
  );
}

/** Class for text inputs, selects and textareas placed inside a Field. */
export const controlClass = 'fr-control';
