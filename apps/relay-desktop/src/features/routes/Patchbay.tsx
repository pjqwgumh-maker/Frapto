// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CordLayer } from './CordLayer';
import { Inlet } from './Inlet';
import { TargetJack } from './TargetJack';
import {
  buildLinks,
  computeCords,
  jackOrder,
  jackStatusOf,
  providerOf,
  warningKey,
  type JackStatus,
  routeWarnings,
  targetId,
  targetWarnings,
} from './layout';
import { useAnchors } from './useAnchors';

type Route = Schemas['Route'];

const reducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The patchbay. Inlets (routes) on the left, target jacks on the right, cords
 * between. The selected route's targets are listed first in try order, so its
 * cords run in order and carry number tags; other routes' cords lie behind it
 * and cross where they share a target. Read-only in this step.
 */
export function Patchbay(p: {
  routes: Route[];
  selected: string;
  onSelect: (name: string) => void;
  health: Schemas['RouteHealth'][] | undefined;
  providers: Schemas['ProviderHealth'][] | undefined;
  warnings: Schemas['Problem'][];
  stale: boolean;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);

  const links = useMemo(() => buildLinks(p.routes), [p.routes]);
  const { own, others } = useMemo(() => jackOrder(p.routes, p.selected), [p.routes, p.selected]);
  const tWarn = useMemo(() => targetWarnings(p.routes, p.warnings), [p.routes, p.warnings]);
  const rWarn = useMemo(() => routeWarnings(p.routes, p.warnings), [p.routes, p.warnings]);

  // Lookups, built once. The selected route's own entry wins for a shared target.
  const lookups = useMemo(() => {
    const first = (name: string) => (a: { name: string }, b: { name: string }) =>
      Number(b.name === name) - Number(a.name === name);
    const health = new Map<string, Schemas['TargetHealth']>();
    for (const r of [...(p.health ?? [])].sort(first(p.selected))) {
      for (const x of r.targets) if (!health.has(x.target)) health.set(x.target, x);
    }
    const caps = new Map<string, number | undefined>();
    for (const r of [...p.routes].sort(first(p.selected))) {
      for (const x of r.targets) if (!caps.has(targetId(x))) caps.set(targetId(x), x.max_daily_usd);
    }
    const status = new Map<string, JackStatus>();
    for (const id of new Set([...own, ...others])) {
      const keys = p.providers?.find((x) => x.id === providerOf(id))?.keys;
      status.set(id, jackStatusOf(health.get(id), keys));
    }
    const orders = new Map<string, number[]>();
    for (const l of links) {
      if (l.inlet !== p.selected) continue;
      orders.set(l.jack, [...(orders.get(l.jack) ?? []), l.order]);
    }
    // Warnings only for the selected route's own targets, by route + index.
    const warns = new Map<string, string[]>();
    p.routes
      .find((r) => r.name === p.selected)
      ?.targets.forEach((t, i) => {
        const w = tWarn.get(warningKey(p.selected, i));
        if (w) warns.set(targetId(t), [...(warns.get(targetId(t)) ?? []), ...w]);
      });
    return { health, caps, status, orders, warns };
  }, [p.health, p.providers, p.routes, p.selected, links, own, others, tWarn]);
  const stateOf = (id: string) => lookups.status.get(id)?.state ?? 'unknown';

  const layoutKey = [
    p.selected,
    ...p.routes.map((r) => `${r.name}:${r.targets.map(targetId).join(',')}`),
    JSON.stringify([...lookups.warns]),
  ].join('|');
  const anchors = useAnchors(root, layoutKey);
  const cords = useMemo(() => computeCords(anchors.inlets, anchors.jacks, links), [anchors, links]);

  const jack = (id: string) => (
    <TargetJack
      key={id}
      id={id}
      orders={lookups.orders.get(id) ?? []}
      status={lookups.status.get(id) ?? { state: 'unknown', reason: 'unknown' }}
      health={lookups.health.get(id)}
      maxDailyUsd={lookups.caps.get(id)}
      warnings={lookups.warns.get(id) ?? []}
    />
  );
  const selectedRoute = p.routes.find((r) => r.name === p.selected);

  return (
    <div className="pb" ref={root} data-stale={p.stale ? 'true' : undefined}>
      <CordLayer
        cords={cords}
        routes={p.routes.map((r) => r.name)}
        selected={p.selected}
        stateOf={stateOf}
        draw={!reducedMotion()}
      />
      <div className="pb-col pb-col--inlets">
        <h3 className="pb-colhead" id="pb-inlets">
          {t('routes.inlets.title')}
        </h3>
        <ul className="pb-inlets" aria-labelledby="pb-inlets">
          {p.routes.map((r) => (
            <Inlet
              key={r.name}
              name={r.name}
              {...(r.category ? { category: r.category } : {})}
              targets={r.targets.length}
              selected={r.name === p.selected}
              warnings={rWarn.get(r.name) ?? []}
              onSelect={() => p.onSelect(r.name)}
            />
          ))}
        </ul>
        {p.stale && <p className="pb-stale">{t('routes.stale')}</p>}
      </div>
      <div className="pb-col pb-col--jacks">
        <h3 className="pb-colhead" id="pb-jacks">
          {t('routes.targets.own', { name: p.selected })}
        </h3>
        {selectedRoute && selectedRoute.targets.length === 0 ? (
          <p className="pb-none">{t('routes.targets.none')}</p>
        ) : (
          <ol className="pb-jacks" aria-labelledby="pb-jacks">
            {own.map(jack)}
          </ol>
        )}
        {others.length > 0 && (
          <>
            <h3 className="pb-colhead pb-colhead--other" id="pb-jacks-other">
              {t('routes.targets.others')}
            </h3>
            <ul className="pb-jacks pb-jacks--other" aria-labelledby="pb-jacks-other">
              {others.map(jack)}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
