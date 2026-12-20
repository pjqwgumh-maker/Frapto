// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Button, EmptyState, Lamp, Mono, type LampState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { formatMinutes, minutesUntil } from './format';
import { useLampBoot } from './lampBoot';
import { useHealth } from './useHealth';

type Health = Schemas['HealthDeep'];

function BootLamp({ state, delay }: { state: LampState; delay: number | undefined }) {
  const { t } = useTranslation();
  return (
    <span
      className="dash-lamp"
      data-boot={delay === undefined ? undefined : 'true'}
      style={delay === undefined ? undefined : { ['--boot-delay' as string]: `${delay}ms` }}
    >
      <Lamp state={state} label={t(`shell.lamp.${state}`)} />
    </span>
  );
}

function Cooldown({ k, now }: { k: Schemas['KeyHealth']; now: number }) {
  const { t, i18n } = useTranslation();
  if (k.state !== 'cooling' || !k.until) return null;
  const minutes = minutesUntil(k.until, now);
  return (
    <>
      {minutes === 0 ? t('dashboard.keys.cooldownEnding') : formatMinutes(minutes, i18n.language)}
    </>
  );
}

function Table({ health }: { health: Health }) {
  const { t } = useTranslation();
  const lamps = health.providers.reduce((n, p) => n + 1 + p.keys.length, 0);
  const plan = useLampBoot(lamps);
  const now = Date.now();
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
              <BootLamp state={p.status} delay={plan?.[index++]} />{' '}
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
      <EmptyState
        title={t('dashboard.error.title')}
        body={t('dashboard.error.body')}
        action={
          <Button variant="secondary" onClick={() => void health.refetch()}>
            {t('dashboard.error.retry')}
          </Button>
        }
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
