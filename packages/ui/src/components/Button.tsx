// SPDX-License-Identifier: Apache-2.0
import type { ButtonHTMLAttributes, MouseEvent } from 'react';

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant: 'primary' | 'secondary' | 'danger' | 'quiet';
  busy?: boolean;
};

/**
 * While `busy` the button stays focusable (focus is not lost mid-request)
 * but swallows clicks and Enter/Space, so a request cannot be sent twice.
 */
export function Button({
  variant,
  busy,
  onClick,
  className,
  children,
  type,
  ...rest
}: ButtonProps) {
  function handleClick(e: MouseEvent<HTMLButtonElement>) {
    if (busy) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  }
  return (
    <button
      {...rest}
      type={type ?? 'button'}
      className={className ? `fr-button ${className}` : 'fr-button'}
      data-variant={variant}
      aria-busy={busy ? 'true' : undefined}
      aria-disabled={busy || rest.disabled ? 'true' : undefined}
      onClick={handleClick}
    >
      {busy && (
        <svg
          className="fr-button__busy"
          width="14"
          height="14"
          viewBox="0 0 14 14"
          aria-hidden="true"
        >
          <path
            d="M7 1.5a5.5 5.5 0 1 1-5.5 5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
          />
        </svg>
      )}
      {children}
    </button>
  );
}
