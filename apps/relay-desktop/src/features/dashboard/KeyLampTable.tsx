// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Button, EmptyState, Lamp, Mono, type LampState } from '@frapto/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadErrorState } from '../../app/ReadErrorState';
import { qk } from '../../app/queries/keys';
import { worst } from '../../app/shell/lamps';
import { useNavigate } from 'react-router-dom';
import { formatMinutes, minutesUntil } from './format';
import { useLampBoot } from './lampBoot';
import { useHealth } from './useHealth';

type Health = Schemas['HealthDeep'];

function BootLamp({
  state,
  delay,
  label,
}: {
  state: LampState;
  delay: number | undefined;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <span
      className="dash-lamp"
      data-boot={delay === undefined ? undefined : 'true'}
      style={delay === undefined ? undefined : { ['--boot-delay' as string]: `${delay}ms` }}
    >
      <Lamp state={state} label={label ?? t(`shell.lamp.${state}`)} />
    </span>
  );
}

function Cooldown({ k, now }: { k: Schemas['KeyHealth']; now: number }) {
  const { t, i18n } = useTranslation();
  if (k.state !== 'cooling') return null;
  if (!k.until) return <>{t('dashboard.keys.cooldownUnknown')}</>;
  const minutes = minutesUntil(k.until, now);
  return (
    <>
      {minutes === 0 ? t('dashboard.keys.cooldownEnding') : formatMinutes(minutes, i18n.language)}
    </>
  );
}

/** Cooldowns are shown in minutes, so a slow tick is enough to keep them true. */
const REFRESH_MS = 30_000;

/**
 * `Date.now()`, refreshed every 30 seconds (not while the window is hidden). When a
 * cooldown has ended, Relay is asked once for the key's real state: it may be usable
 * again, or cooling once more.
 */
function useNowAndRecheck(health: Health): number {
  const [now, setNow] = useState(() => Date.now());
  const qc = useQueryClient();
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, REFRESH_MS);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    for (const p of health.providers)
      for (const k of p.keys) {
        if (k.state !== 'cooling' || !k.until || Date.parse(k.until) > now) continue;
        const mark = `${p.id}/${k.id}/${k.until}`;
        if (asked.current.has(mark)) continue;
        asked.current.add(mark);
        void qc.invalidateQueries({ queryKey: qk.healthDeep });
      }
  }, [health, now, qc]);
  return now;
}

/**
 * A provider whose every key is cooling down reports "down", but it is waiting, not broken:
 * it is shown as paused (the half lamp) and comes back by itself.
 */
function onlyPaused(p: Health['providers'][number]): boolean {
  return p.status === 'down' && p.keys.length > 0 && p.keys.every((k) => k.state === 'cooling');
}

function providerState(p: Health['providers'][number]): LampState {
  if (onlyPaused(p)) return 'cooling';
  return worst([
    p.status,
    ...p.keys.filter((k) => k.state === 'invalid' || k.state === 'cooling').map((k) => k.state),
  ]);
}

function Table({ health }: { health: Health }) {
  const { t } = useTranslation();
  const lamps = health.providers.reduce((n, p) => n + 1 + p.keys.length, 0);
  const plan = useLampBoot(lamps);
  const now = useNowAndRecheck(health);
  let index = 0;
  return (
    <table className="dash-keys">
      <thead>
        <tr>
          <th scope="col">{t('dashboard.keys.col.state')}</th>
          <th scope="col">{t('dashboard.keys.col.key')}</th>
          <th scope="col" className="dash-keys__num">
            {t('dashboard.keys.col.failures')}
          </th>
          <th scope="col">{t('dashboard.keys.col.cooldown')}</th>
          <th scope="col">{t('dashboard.keys.col.lastError')}</th>
        </tr>
      </thead>
      {health.providers.map((p) => (
        <tbody key={p.id}>
          <tr className="dash-keys__provider">
            <th scope="rowgroup" colSpan={5}>
              <BootLamp
                state={providerState(p)}
                delay={plan?.[index++]}
                {...(onlyPaused(p) ? { label: t('dashboard.lamp.paused') } : {})}
              />{' '}
              <Mono className="dash-keys__pid">{p.id}</Mono>{' '}
              <span className="dash-keys__ptype">{p.type}</span>
            </th>
          </tr>
          {p.keys.length === 0 && (
            <tr className="dash-keys__none">
              <td colSpan={5}>{t('dashboard.keys.noKeys')}</td>
            </tr>
          )}
          {p.keys.map((k) => (
            <tr key={k.id} data-state={k.state}>
              <td>
                <BootLamp state={k.state} delay={plan?.[index++]} />
              </td>
              <th scope="row">
                <Mono className="dash-keys__name">{k.name}</Mono>
              </th>
              <td className="dash-keys__num">
                <Mono>{k.failures}</Mono>
              </td>
              <td className="dash-keys__cool">
                <Cooldown k={k} now={now} />
              </td>
              <td>{k.last_error_class ? <Mono>{k.last_error_class}</Mono> : null}</td>
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  );
}

/** Providers with their keys: a lamp, the key's name, how often it failed, when it is back. */
export function KeyLampTable() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const health = useHealth();
  if (health.isPending) return <p className="dash-loading">{t('dashboard.loading')}</p>;
  if (!health.data) {
    return (
      <ReadErrorState
        error={health.error}
        title={t('dashboard.error.title')}
        body={t('dashboard.error.body')}
        retryLabel={t('dashboard.error.retry')}
        onRetry={() => void health.refetch()}
      />
    );
  }
  if (health.data.providers.length === 0) {
    return (
      <EmptyState
        title={t('dashboard.keys.empty.title')}
        body={t('dashboard.keys.empty.body')}
        action={
          <Button variant="primary" onClick={() => navigate('/providers')}>
            {t('dashboard.keys.empty.action')}
          </Button>
        }
      />
    );
  }
  return <Table health={health.data} />;
}
