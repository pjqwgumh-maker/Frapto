// SPDX-License-Identifier: Apache-2.0
import { Icon, type IconProps } from './Icon';

/** The plug at the end of a cord: sleeve, tip and the wire leaving left. */
export function CordTerminalIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M2.5 12H8" />
      <path d="M8 8h6v8H8z" />
      <path d="M14 10.5h7.5v3H14z" fill="currentColor" />
    </Icon>
  );
}
