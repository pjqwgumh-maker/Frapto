// SPDX-License-Identifier: Apache-2.0
import type { ReactNode, SVGProps } from 'react';

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'children'> & { size?: number };

/**
 * One drawing grammar for the whole set: 24 grid, 1.75 stroke, butt caps and
 * mitred corners (cut metal, not rounded plastic), a strip or a jack as the
 * recurring motif. Icons are decorative: the text next to them names them.
 */
export function Icon({ size = 24, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="butt"
      strokeLinejoin="miter"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}
