// SPDX-License-Identifier: Apache-2.0
import type { RackId } from '../shell/lamps';

/** Hash paths (HashRouter): #/ #/providers #/keys #/routes #/test #/logs #/settings */
export interface ScreenMeta {
  path: string;
  /** The rack item that is "current" on this path. */
  rack: RackId;
  titleKey: string;
}

export const screens: ScreenMeta[] = [
  { path: '/', rack: 'dashboard', titleKey: 'shell.rack.dashboard' },
  { path: '/providers', rack: 'providers', titleKey: 'shell.rack.providers' },
  // Keys are managed beside the providers that use them, so the Providers item stays current.
  { path: '/keys', rack: 'providers', titleKey: 'shell.title.keys' },
  { path: '/routes', rack: 'routes', titleKey: 'shell.rack.routes' },
  { path: '/test', rack: 'test', titleKey: 'shell.rack.test' },
  { path: '/logs', rack: 'logs', titleKey: 'shell.rack.logs' },
  { path: '/settings', rack: 'settings', titleKey: 'shell.rack.settings' },
];

export function screenFor(pathname: string): ScreenMeta {
  // A request opened from the dashboard (#/logs/<id>) belongs to the Logs item.
  const path = pathname.startsWith('/logs/')
    ? '/logs'
    : pathname.startsWith('/routes/')
      ? '/routes'
      : pathname;
  return screens.find((s) => s.path === path) ?? (screens[0] as ScreenMeta);
}
