// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, EmptyState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useIsStale } from '../../app/connection/useConnectionState';
import { Patchbay } from './Patchbay';
import { SimulateSlot } from './SimulateSlot';
import { jackStatusOf, providerOf } from './layout';
import { useRoutes } from './useRoutes';
import './routes.css';

/** Routes: the names your apps call and the targets each one tries, in order. */
export function RoutesScreen() {
  const { t } = useTranslation();
  const { name: wanted } = useParams();
  const navigate = useNavigate();
  const stale = useIsStale();
  const { list, routes, health, providers, warnings } = useRoutes();

  if (list.isPending) return <p className="routes-note">{t('routes.loading')}</p>;
  if (!routes) {
    return (
      <EmptyState
        title={t('routes.error.title')}
        body={t('routes.error.body')}
        action={
          <Button variant="secondary" onClick={() => void list.refetch()}>
            {t('routes.error.retry')}
          </Button>
        }
      />
    );
  }
  if (routes.length === 0) {
    return (
      <EmptyState
        title={t('routes.empty.title')}
        body={t('routes.empty.body')}
        action={
          <Link className="routes-link" to="/settings">
            {t('routes.empty.action')}
          </Link>
        }
      />
    );
  }

  const found = routes.find((r) => r.name === wanted);
  const current = found ?? routes[0]!;
  const rh = health?.find((r) => r.name === current.name);
  const ready = current.targets.filter((tg) => {
    const id = tg.model ?? tg.provider ?? '';
    const keys = providers?.find((x) => x.id === providerOf(id))?.keys;
    return (
      jackStatusOf(
        rh?.targets.find((x) => x.target === id),
        keys,
      ).state === 'ok'
    );
  }).length;

  return (
    <div className="routes" data-testid="routes-screen">
      <header className="routes-head">
        <p className="routes-head__intro">{t('routes.intro')}</p>
        <SimulateSlot />
      </header>
      {wanted && !found && (
        <Banner tone="info" title={t('routes.missing.title', { name: wanted })}>
          {t('routes.missing.body', { name: wanted, shown: current.name })}
        </Banner>
      )}
      <p className="routes-summary" role="status" aria-live="polite">
        {rh
          ? t('routes.summary', { name: current.name, count: current.targets.length, ready })
          : t('routes.summaryUnchecked', { name: current.name, count: current.targets.length })}
      </p>
      <Patchbay
        routes={routes}
        selected={current.name}
        onSelect={(n) => void navigate(`/routes/${encodeURIComponent(n)}`)}
        health={health}
        providers={providers}
        warnings={warnings}
        stale={stale}
      />
    </div>
  );
}
