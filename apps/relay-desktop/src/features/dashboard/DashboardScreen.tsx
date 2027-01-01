// SPDX-License-Identifier: Apache-2.0
import { Banner, Lamp } from '@frapto/ui';
import { useEffect, useRef } from 'react';
import { AskAssistant } from '../../app/shell/AskAssistant';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useIsStale } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import { FirstRun } from '../onboarding/FirstRun';
import { useSetupState } from '../onboarding/setupStore';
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
        <Banner
          tone="warn"
          title={t('dashboard.sync.title')}
          actions={
            <>
              <Link className="read-error-link" to="/settings">
                {t('dashboard.sync.action')}
              </Link>
              <AskAssistant
                label={t('assistant.entry.dashboard.button')}
                question={t('assistant.entry.dashboard.question')}
                scope={{ kind: 'config' }}
              />
            </>
          }
        >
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
 * An empty relay (no provider and no route anywhere) gets first-run setup in place of the
 * dashboard. Once it has begun it stays until every step is done, even after the first
 * provider appears and even if the user visits another screen and comes back: the latch is
 * a memory-only store above the routes. Setup ends when every step is done and the relay
 * is no longer empty; deleting everything later starts it again. While the first read is
 * pending nothing is shown but a note, and a failed read is never taken for an empty relay.
 */
export function DashboardScreen() {
  const { t } = useTranslation();
  const health = useHealthDeep();
  const [setup, setSetup] = useSetupState();
  const empty =
    health.data !== undefined &&
    health.data.providers.length === 0 &&
    health.data.routes.length === 0;
  const settled = useRef(false);
  if (!health.isPending) settled.current = true;

  useEffect(() => {
    if (empty && !setup.active) setSetup({ active: true });
  }, [empty, setup.active, setSetup]);

  // Only the very first read hides the dashboard: a failed read that retries when a section
  // mounts must not flip the screen back to the note.
  if (!settled.current && health.isPending) {
    return <p className="firstrun-note">{t('dashboard.loading')}</p>;
  }
  if (setup.active || empty) return <SetupOrDashboard empty={empty} />;
  return <DashboardBody />;
}

/** Only while setup is on does the dashboard read the four setup lists. */
function SetupOrDashboard({ empty }: { empty: boolean }) {
  const { loading, progress } = useSetupProgress();
  const [setup, setSetup] = useSetupState();
  const done = !loading && progress.current === 'done';
  useEffect(() => {
    if (setup.active && done && !empty) setSetup({ active: false, keySkipped: false });
  }, [setup.active, done, empty, setSetup]);
  return done ? <DashboardBody /> : <FirstRun />;
}
