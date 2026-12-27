// SPDX-License-Identifier: Apache-2.0
import {
  DashboardIcon,
  Lamp,
  LogsIcon,
  ModelsIcon,
  ProvidersIcon,
  RoutesIcon,
  SettingsIcon,
  TestIcon,
  UsageIcon,
  type LampState,
} from '@frapto/ui';
import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import type { RackId } from './lamps';
import { PrefControls } from './Theme';

interface Item {
  id: RackId;
  to: string | null; // null: a frame only (Phase 2b), shown disabled
  Icon: ComponentType<{ size?: number }>;
}

export const rackItems: Item[] = [
  { id: 'dashboard', to: '/', Icon: DashboardIcon },
  { id: 'providers', to: '/providers', Icon: ProvidersIcon },
  { id: 'routes', to: '/routes', Icon: RoutesIcon },
  { id: 'models', to: null, Icon: ModelsIcon },
  { id: 'test', to: '/test', Icon: TestIcon },
  { id: 'logs', to: '/logs', Icon: LogsIcon },
  { id: 'usage', to: null, Icon: UsageIcon },
  { id: 'settings', to: '/settings', Icon: SettingsIcon },
];

export function Rack(p: {
  expanded: boolean;
  onToggle(): void;
  current: RackId;
  lamps: Record<RackId, LampState>;
  /** The providers lamp is half because a provider is waiting on cooling keys: say "Paused", as the dashboard does. */
  paused?: boolean;
}) {
  const { t } = useTranslation();
  const compact = !p.expanded;
  const onKeys = useLocation().pathname === '/keys';
  return (
    <nav
      className="app-rack"
      data-rack
      data-expanded={p.expanded ? 'true' : 'false'}
      aria-label={t('shell.navLabel')}
    >
      <div className="app-rack__head">
        <span className="app-rack__mark" aria-hidden="true">
          <svg
            width="28"
            height="28"
            viewBox="0 0 28 28"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
          >
            <circle cx="7" cy="14" r="3" />
            <circle cx="21" cy="14" r="3" />
            <path d="M10 14h8" stroke="var(--brass)" />
          </svg>
        </span>
        <span className="app-rack__name">{t('shell.appName')}</span>
        <button
          type="button"
          className="app-rack__toggle"
          aria-expanded={p.expanded}
          aria-label={p.expanded ? t('shell.rack.collapse') : t('shell.rack.expand')}
          onClick={p.onToggle}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            aria-hidden="true"
            focusable="false"
          >
            <path d={p.expanded ? 'M10 3L5 8l5 5' : 'M6 3l5 5-5 5'} />
          </svg>
        </button>
      </div>
      <ul className="app-rack__list">
        {rackItems.map(({ id, to, Icon }) => {
          const label = t(`shell.rack.${id}`);
          const lamp = (
            <Lamp
              state={p.lamps[id]}
              label={
                p.paused && p.lamps[id] === 'cooling' && (id === 'providers' || id === 'dashboard')
                  ? t('dashboard.lamp.paused')
                  : t(`shell.lamp.${p.lamps[id]}`)
              }
              compact={compact}
            />
          );
          const body = (
            <>
              <span className="app-rack__icon">
                <Icon size={24} />
              </span>
              <span className="app-rack__label">{label}</span>
              <span className="app-rack__lamp">{lamp}</span>
            </>
          );
          if (to === null) {
            return (
              <li key={id} className="app-rack__item" data-disabled="true">
                <button
                  type="button"
                  className="app-rack__link"
                  disabled
                  title={t('shell.rack.soon')}
                >
                  {body}
                </button>
              </li>
            );
          }
          const isCurrent = p.current === id;
          return (
            <li key={id} className="app-rack__item">
              <Link
                to={to}
                className="app-rack__link"
                aria-current={isCurrent ? 'page' : undefined}
                data-current={isCurrent ? 'true' : undefined}
              >
                {body}
              </Link>
              {id === 'providers' && (
                <ul className="app-rack__sub">
                  <li>
                    <Link
                      to="/keys"
                      className="app-rack__sublink"
                      aria-current={onKeys ? 'page' : undefined}
                      data-current={onKeys ? 'true' : undefined}
                    >
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        aria-hidden="true"
                        focusable="false"
                      >
                        <circle cx="5" cy="8" r="2.75" />
                        <path d="M7.75 8H14M11.5 8v2.5" />
                      </svg>
                      <span className="app-rack__sublabel">{t('shell.title.keys')}</span>
                    </Link>
                  </li>
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <PrefControls expanded={p.expanded} />
    </nav>
  );
}
