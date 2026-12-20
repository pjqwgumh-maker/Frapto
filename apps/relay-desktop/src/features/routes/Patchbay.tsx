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
  jackStateOf,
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
  warnings: Schemas['Problem'][];
  stale: boolean;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);

  const links = useMemo(() => buildLinks(p.routes), [p.routes]);
  const { own, others } = useMemo(() => jackOrder(p.routes, p.selected), [p.routes, p.selected]);
  const tWarn = useMemo(() => targetWarnings(p.routes, p.warnings), [p.routes, p.warnings]);
  const rWarn = useMemo(() => routeWarnings(p.routes, p.warnings), [p.routes, p.warnings]);

  // The selected route's own entry wins, so a shared target shows what that route sees.
  const healthOf = (id: string) =>
    [...(p.health ?? [])]
      .sort((a, b) => Number(b.name === p.selected) - Number(a.name === p.selected))
      .flatMap((r) => r.targets)
      .find((x) => x.target === id);
  const capOf = (id: string) =>
    [...p.routes]
      .sort((a, b) => Number(b.name === p.selected) - Number(a.name === p.selected))
      .flatMap((r) => r.targets)
      .find((x) => targetId(x) === id)?.max_daily_usd;
  const stateOf = (id: string) => jackStateOf(healthOf(id));
  const ordersOf = (id: string) =>
    links.filter((l) => l.inlet === p.selected && l.jack === id).map((l) => l.order);

  const layoutKey = [
    p.selected,
    ...p.routes.map((r) => `${r.name}:${r.targets.map(targetId).join(',')}`),
    JSON.stringify([...tWarn]),
  ].join('|');
  const anchors = useAnchors(root, layoutKey);
  const cords = useMemo(() => computeCords(anchors.inlets, anchors.jacks, links), [anchors, links]);

  const jack = (id: string) => (
    <TargetJack
      key={id}
      id={id}
      orders={ordersOf(id)}
      state={stateOf(id)}
      health={healthOf(id)}
      maxDailyUsd={capOf(id)}
      warnings={tWarn.get(id) ?? []}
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
