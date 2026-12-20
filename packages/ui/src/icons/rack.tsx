// SPDX-License-Identifier: Apache-2.0
import { Icon, type IconProps } from './Icon';

/** A strip with scale ticks and one lamp. */
export function DashboardIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3 5.5h18v13H3z" />
      <path d="M7 15v-3M10.5 15v-5M14 15v-2" />
      <circle cx="17.5" cy="9.5" r="1.5" />
    </Icon>
  );
}

/** Two strips, each with a jack on the left. */
export function ProvidersIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3 4.5h18v6H3zM3 13.5h18v6H3z" />
      <circle cx="7" cy="7.5" r="1.25" />
      <circle cx="7" cy="16.5" r="1.25" />
      <path d="M12 7.5h5M12 16.5h5" />
    </Icon>
  );
}

/** Two jacks left, two right, one cord crossing. */
export function RoutesIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <circle cx="4.5" cy="7" r="1.5" />
      <circle cx="4.5" cy="17" r="1.5" />
      <circle cx="19.5" cy="7" r="1.5" />
      <circle cx="19.5" cy="17" r="1.5" />
      <path d="M6 7h3c4 0 2 10 6 10h3M6 17h3c4 0 2-10 6-10h3" />
    </Icon>
  );
}

/** A chip: the thing behind the jack. */
export function ModelsIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M7 7h10v10H7z" />
      <path d="M10 7V3.5M14 7V3.5M10 20.5V17M14 20.5V17M7 10H3.5M7 14H3.5M20.5 10H17M20.5 14H17" />
      <path d="M10 12h4" />
    </Icon>
  );
}

/** A test probe pulse. */
export function TestIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M2.5 12h4.5l2-6 3.5 12 2.5-6h7" />
    </Icon>
  );
}

/** Rows of a ledger, newest on top. */
export function LogsIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.5 6h2M9 6h11.5M3.5 12h2M9 12h11.5M3.5 18h2M9 18h7" />
    </Icon>
  );
}

/** Three scale bars on a baseline. */
export function UsageIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.5 20.5h17" />
      <path d="M6.5 17v-4M12 17V8M17.5 17v-7" />
    </Icon>
  );
}

/** Two slider rails with square knobs. */
export function SettingsIcon(p: IconProps) {
  return (
    <Icon {...p}>
      <path d="M3.5 8h17M3.5 16h17" />
      <path d="M7 5.5h3v5H7zM14 13.5h3v5h-3z" fill="currentColor" />
    </Icon>
  );
}

export const rackIcons = {
  dashboard: DashboardIcon,
  providers: ProvidersIcon,
  routes: RoutesIcon,
  models: ModelsIcon,
  test: TestIcon,
  logs: LogsIcon,
  usage: UsageIcon,
  settings: SettingsIcon,
} as const;

export type RackIconName = keyof typeof rackIcons;
