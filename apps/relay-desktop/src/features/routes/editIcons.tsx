// SPDX-License-Identifier: Apache-2.0
import { Icon, type IconProps } from '@frapto/ui';

/** Two columns of three studs: the handle of a target you can pick up. */
export function GripIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M8 6h2M8 12h2M8 18h2M14 6h2M14 12h2M14 18h2" strokeWidth={2.5} />
    </Icon>
  );
}
export function UpIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 19V6M6 11l6-6 6 6" />
    </Icon>
  );
}
export function DownIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M12 5v13M6 13l6 6 6-6" />
    </Icon>
  );
}
export function RemoveIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M6 6l12 12M18 6L6 18" />
    </Icon>
  );
}
/** A diamond: the edit bar's "this differs from what Relay holds". Filled when unsaved, with a check when saved. */
export function DraftMark(p: { unsaved: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      {p.unsaved ? (
        <path d="M7 1.5L12.5 7 7 12.5 1.5 7z" fill="currentColor" />
      ) : (
        <path d="M2.5 7.5l3 3 6-6.5" fill="none" stroke="currentColor" strokeWidth="1.75" />
      )}
    </svg>
  );
}
