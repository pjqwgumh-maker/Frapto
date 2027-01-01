// SPDX-License-Identifier: Apache-2.0
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import type { Schemas } from '@frapto/api-client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CordLayer, type CordSim } from './CordLayer';
import { Inlet } from './Inlet';
import { sortIds } from './reorder';
import { SortableJack } from './SortableJack';
import { TargetJack } from './TargetJack';
import {
  buildLinks,
  computeCords,
  jackOrder,
  jackStatusOf,
  type JackSim,
  providerOf,
  warningKey,
  type JackStatus,
  routeWarnings,
  targetId,
  targetWarnings,
} from './layout';
import { useAnchors } from './useAnchors';
import { isLit } from './simulate/groups';
import type { ReplayView } from './simulate/replayView';

type Route = Schemas['Route'];

const reducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Editing: what the screen lets the panel change, and what Relay refused. */
export interface PatchbayEdit {
  /** Stale or saving: handles and buttons stay in place but do nothing. */
  disabled: boolean;
  onMove(from: number, to: number): void;
  onRemove(index: number): void;
  /** Relay's refusals, by index in the selected route's targets. */
  problems: Map<number, string[]>;
}

const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

/**
 * The patchbay. Inlets (routes) on the left, target jacks on the right, cords
 * between. The selected route's targets are listed first in try order, so its
 * cords run in order and carry number tags; other routes' cords lie behind it
 * and cross where they share a target. With `edit`, the selected route's
 * targets can be moved, removed and renumbered; the cords follow.
 */
export function Patchbay(p: {
  routes: Route[];
  selected: string;
  onSelect: (name: string) => void;
  health: Schemas['RouteHealth'][] | undefined;
  providers: Schemas['ProviderHealth'][] | undefined;
  warnings: Schemas['Problem'][];
  stale: boolean;
  edit?: PatchbayEdit;
  /** A dry run of the selected route, being lit cord by cord. Absent: the board shows its own order. */
  replay?: ReplayView | undefined;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const selectedRoute = p.routes.find((r) => r.name === p.selected);
  const sids = useMemo(() => sortIds(selectedRoute?.targets ?? []), [selectedRoute]);
  const editing = p.edit !== undefined;
  const [heard, setHeard] = useState('');
  const [tick, setTick] = useState(0);
  const pendingFocus = useRef<{ sid: string; act: string } | null>(null);
  const dragFrom = useRef(-1);
  const dragAt = useRef(-1);

  // The jacks glide for a moment after a drop; the cords are re-read every frame until they stop.
  const settleTimer = useRef(0);
  const follow = useCallback((ms: number) => {
    cancelAnimationFrame(settleTimer.current);
    const until = performance.now() + ms;
    const step = () => {
      setTick((n) => n + 1);
      if (performance.now() < until) settleTimer.current = requestAnimationFrame(step);
    };
    settleTimer.current = requestAnimationFrame(step);
  }, []);
  // Leaving mid-glide ends the frame loop; nothing keeps reading a bay that is gone.
  useEffect(() => () => cancelAnimationFrame(settleTimer.current), []);

  const links = useMemo(() => {
    const all = buildLinks(p.routes);
    // In the editor a target named twice is two jacks; the selected route's cords go to its own.
    return editing
      ? all.map((l) => (l.inlet === p.selected ? { ...l, jack: sids[l.order - 1] ?? l.jack } : l))
      : all;
  }, [p.routes, p.selected, sids, editing]);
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
  const idOfSid = useMemo(
    () => new Map(sids.map((sid, i) => [sid, targetId(selectedRoute?.targets[i] ?? {})])),
    [sids, selectedRoute],
  );
  const stateOf = (jackKey: string) =>
    lookups.status.get(idOfSid.get(jackKey) ?? jackKey)?.state ?? 'unknown';

  const layoutKey = [
    p.selected,
    ...p.routes.map((r) => `${r.name}:${r.targets.map(targetId).join(',')}`),
    JSON.stringify([...lookups.warns]),
    String(tick),
  ].join('|');
  const anchors = useAnchors(root, layoutKey);
  const cords = useMemo(() => computeCords(anchors.inlets, anchors.jacks, links), [anchors, links]);

  // The replay, by cord (the selected route's) and by jack (its own targets).
  const sim = useMemo(() => {
    const byCord = new Map<string, CordSim>();
    const byJack = new Map<string, JackSim>();
    const r = p.replay;
    if (!r) return { byCord, byJack, on: false };
    for (const a of r.attempts) {
      const state: JackSim = {
        n: a.n,
        visual: a.visual,
        first: a.first,
        lit: isLit(a, r.lit),
        fresh: r.playing && a.startStep === r.lit,
        ...(a.reason !== undefined ? { reason: a.reason } : {}),
      };
      byJack.set(a.target, state);
    }
    for (const c of cords) {
      if (c.inlet !== p.selected) continue;
      const s = byJack.get(idOfSid.get(c.jack) ?? c.jack);
      byCord.set(c.id, s ?? 'none');
    }
    return { byCord, byJack, on: true };
  }, [p.replay, cords, p.selected, idOfSid]);

  const unknown: JackStatus = { state: 'unknown', reason: 'unknown' };
  const jack = (id: string) => (
    <TargetJack
      key={id}
      id={id}
      orders={lookups.orders.get(id) ?? []}
      status={lookups.status.get(id) ?? unknown}
      health={lookups.health.get(id)}
      maxDailyUsd={lookups.caps.get(id)}
      warnings={lookups.warns.get(id) ?? []}
      sim={sim.byJack.get(id)}
    />
  );

  const edit = p.edit;
  const moveBy = (from: number, to: number, act: string) => {
    if (!edit || edit.disabled || from === to) return;
    const sid = sids[from] ?? '';
    pendingFocus.current = { sid, act };
    setHeard(t('routes.dnd.end', { name: idOfSid.get(sid) ?? sid, from: from + 1, to: to + 1 }));
    edit.onMove(from, to);
    follow(reducedMotion() ? 0 : 320);
  };
  const removeAt = (index: number) => {
    if (!edit || edit.disabled) return;
    const sid = sids[index] ?? '';
    // Focus goes to the target that takes its place.
    const next = sids[index + 1] ?? sids[index - 1];
    pendingFocus.current = next ? { sid: next, act: 'remove' } : { sid: '', act: 'none' };
    setHeard(t('routes.removed', { name: idOfSid.get(sid) ?? sid }));
    edit.onRemove(index);
    follow(reducedMotion() ? 0 : 320);
  };
  useLayoutEffect(() => {
    const f = pendingFocus.current;
    if (!f) return;
    pendingFocus.current = null;
    if (f.act === 'none') {
      root.current?.querySelector<HTMLElement>('.pb-none')?.focus();
      return;
    }
    const li = [...(root.current?.querySelectorAll<HTMLElement>('[data-sid]') ?? [])].find(
      (n) => n.getAttribute('data-sid') === f.sid,
    );
    li?.querySelector<HTMLElement>(`[data-act="${f.act}"]`)?.focus();
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const nameOfSid = (sid: unknown) => idOfSid.get(String(sid)) ?? String(sid);
  const posOf = (sid: unknown) => sids.indexOf(String(sid)) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => {
      dragFrom.current = posOf(active.id);
      dragAt.current = dragFrom.current;
      return t('routes.dnd.start', {
        name: nameOfSid(active.id),
        pos: posOf(active.id),
        total: sids.length,
      });
    },
    onDragOver: ({ active, over }) => {
      // Picking up reports "over" the place it already holds; that would drown out "picked up".
      if (!over || posOf(over.id) === dragAt.current) return undefined;
      dragAt.current = posOf(over.id);
      return t('routes.dnd.over', {
        name: nameOfSid(active.id),
        pos: dragAt.current,
        total: sids.length,
      });
    },
    onDragEnd: ({ active, over }) => {
      const to = over ? posOf(over.id) : dragFrom.current;
      return to === dragFrom.current
        ? t('routes.dnd.same', { name: nameOfSid(active.id), pos: dragFrom.current })
        : t('routes.dnd.end', { name: nameOfSid(active.id), from: dragFrom.current, to });
    },
    onDragCancel: ({ active }) =>
      t('routes.dnd.cancel', { name: nameOfSid(active.id), pos: dragFrom.current }),
  };
  const onDragEnd = (e: DragEndEvent) => {
    if (!edit || !e.over) return;
    const from = sids.indexOf(String(e.active.id));
    const to = sids.indexOf(String(e.over.id));
    if (from < 0 || to < 0 || from === to) return;
    edit.onMove(from, to);
    follow(reducedMotion() ? 0 : 320);
  };

  const ownJacks = (selectedRoute?.targets ?? []).map((tg, i) => {
    const sid = sids[i] ?? '';
    const id = targetId(tg);
    return (
      <SortableJack
        key={sid}
        sid={sid}
        index={i}
        total={sids.length}
        disabled={edit?.disabled ?? true}
        reduced={reducedMotion()}
        problems={edit?.problems.get(i) ?? []}
        onMove={(from, to) => moveBy(from, to, to > from ? 'down' : 'up')}
        onRemove={removeAt}
        id={id}
        orders={[i + 1]}
        status={lookups.status.get(id) ?? unknown}
        health={lookups.health.get(id)}
        maxDailyUsd={tg.max_daily_usd}
        warnings={lookups.warns.get(id) ?? []}
        sim={sim.byJack.get(id)}
      />
    );
  });

  return (
    <div className="pb" ref={root} data-stale={p.stale ? 'true' : undefined}>
      <CordLayer
        cords={cords}
        routes={p.routes.map((r) => r.name)}
        selected={p.selected}
        stateOf={stateOf}
        draw={!reducedMotion()}
        sim={sim.on ? sim.byCord : undefined}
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
          <p className="pb-none" tabIndex={-1}>
            {t('routes.targets.none')}
          </p>
        ) : editing ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[verticalOnly]}
            accessibility={{
              announcements,
              screenReaderInstructions: { draggable: t('routes.dnd.instructions') },
              restoreFocus: true,
            }}
            onDragMove={() => setTick((n) => n + 1)}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={sids} strategy={verticalListSortingStrategy}>
              <ol className="pb-jacks" aria-labelledby="pb-jacks">
                {ownJacks}
              </ol>
            </SortableContext>
          </DndContext>
        ) : (
          <ol className="pb-jacks" aria-labelledby="pb-jacks">
            {own.map(jack)}
          </ol>
        )}
        <p className="fr-sr" role="status" aria-live="polite">
          {heard}
        </p>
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
