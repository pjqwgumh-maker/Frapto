// SPDX-License-Identifier: Apache-2.0
import { Banner, Lamp } from '@frapto/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsStale } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import { FirstRun } from '../onboarding/FirstRun';
import { useSetupProgress } from '../onboarding/useSetupProgress';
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
function DashboardBody() {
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

/**
 * An empty relay (no provider and no route anywhere) gets first-run setup in place of
 * the dashboard. Once it has begun it stays until every step is done, even after the
 * first provider appears; a relay that already has any setup never sees it. The latch is
 * memory only, so a reload in the middle lands on the dashboard, whose empty states point
 * at the next step.
 */
export function DashboardScreen() {
  const health = useHealthDeep();
  const [first, setFirst] = useState(false);
  const empty =
    health.data !== undefined &&
    health.data.providers.length === 0 &&
    health.data.routes.length === 0;
  if (empty && !first) setFirst(true);
  if (first) return <FirstRunOrDashboard />;
  return <DashboardBody />;
}

function FirstRunOrDashboard() {
  const { loading, progress } = useSetupProgress();
  if (!loading && progress.current === 'done') return <DashboardBody />;
  return <FirstRun />;
}
