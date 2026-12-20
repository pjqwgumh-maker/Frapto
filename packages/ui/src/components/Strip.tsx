// SPDX-License-Identifier: Apache-2.0
import { createElement, type HTMLAttributes, type ReactNode } from 'react';

export type StripProps = Omit<HTMLAttributes<HTMLElement>, 'children'> & {
  selected?: boolean;
  as?: 'div' | 'li' | 'tr' | 'button';
  children: ReactNode;
  disabled?: boolean;
};

/**
 * A long, low row. Selection is a Brass bar on the left edge (and
 * aria-current), never a fill. Rows are separated by a 1px line that marks
 * the structure.
 */
export function Strip({ selected, as = 'div', children, className, ...rest }: StripProps) {
  const extra = as === 'button' ? { type: 'button' as const } : {};
  return createElement(
    as,
    {
      ...rest,
      ...extra,
      className: className ? `fr-strip ${className}` : 'fr-strip',
      'data-selected': selected ? 'true' : undefined,
      'aria-current': selected ? 'true' : undefined,
    },
    children,
  );
}
