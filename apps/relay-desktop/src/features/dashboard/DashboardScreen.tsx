// SPDX-License-Identifier: Apache-2.0
import { Banner, Lamp } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { useIsStale } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import { KeyLampTable } from './KeyLampTable';
import { TickStrip } from './TickStrip';
import { breakerSummary } from './useHealth';

function RouteSummary() {
  const { t } = useTranslation();
  const health = useHealthDeep();
  if (!health.data) return null;
  const s = breakerSummary(health.data);
  const text =
    s.total === 0
      ? t('dashboard.routes.none')
      : s.open + s.halfOpen === 0
        ? t('dashboard.routes.allClosed', { total: s.total })
        : s.halfOpen === 0
          ? t('dashboard.routes.someOpen', { open: s.open, total: s.total })
          : t('dashboard.routes.someOpenHalf', { open: s.open, total: s.total, half: s.halfOpen });
  return (
    <p className="dash-routes">
      <Lamp state={s.state} label={t(`shell.lamp.${s.state}`)} compact />
      <span>{text}</span>
    </p>
  );
}

/**
 * Two quiet bands, no headline numbers: what just happened (a tick per
 * request) and what each key is doing (a lamp per key).
 */
export function DashboardScreen() {
  const { t } = useTranslation();
  const stale = useIsStale();
  const health = useHealthDeep();
  return (
    <div className="dash" data-stale={stale ? 'true' : undefined}>
      {health.data && !health.data.config.in_sync && (
        <Banner tone="warn" title={t('dashboard.sync.title')}>
          {t('dashboard.sync.body')}
        </Banner>
      )}
      <section className="dash-section" aria-labelledby="dash-requests">
        <h2 id="dash-requests" className="dash-section__title">
          {t('dashboard.requests.title')}
        </h2>
        <p className="dash-section__hint">{t('dashboard.requests.hint')}</p>
        <TickStrip />
      </section>
      <section className="dash-section" aria-labelledby="dash-keys">
        <h2 id="dash-keys" className="dash-section__title">
          {t('dashboard.keys.title')}
        </h2>
        <KeyLampTable />
      </section>
      <section className="dash-section" aria-labelledby="dash-routes">
        <h2 id="dash-routes" className="dash-section__title">
          {t('dashboard.routes.title')}
        </h2>
        <RouteSummary />
      </section>
    </div>
  );
}
