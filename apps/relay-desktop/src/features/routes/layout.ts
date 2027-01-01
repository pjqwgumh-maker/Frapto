// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { cordPath, type LampState, type Point } from '@frapto/ui';
import type { ReasonCode } from './simulate/reasons';

type Route = Schemas['Route'];
type Target = Schemas['Target'];
type Problem = Schemas['Problem'];

/**
 * What a replay says about one target: its place in the try order, whether a request can go there
 * (`try`) or it is held back (`skipped`), whether the replay has reached it, and whether it has
 * only just been reached (the one that animates).
 */
export interface JackSim {
  n: number;
  visual: 'try' | 'skipped';
  first: boolean;
  lit: boolean;
  fresh: boolean;
  reason?: ReasonCode;
}

/** A measured socket: the middle of an inlet or a jack, in the cord layer's own pixels. */
export interface Anchor {
  id: string;
  x: number;
  y: number;
}

/** One target of one route; `order` is its place in that route's try order, from 1. */
export interface Link {
  inlet: string;
  jack: string;
  order: number;
}

export interface PlacedCord {
  id: string;
  inlet: string;
  jack: string;
  from: Point;
  to: Point;
  d: string;
  order: number;
  /** Where the number tag sits: on the cord, near the target end. */
  labelAt: Point;
}

/** What a target is called: `provider/model`, or the provider alone for search routes. */
export const targetId = (t: Target): string => t.model ?? t.provider ?? '';

export function buildLinks(routes: readonly Route[]): Link[] {
  return routes.flatMap((r) =>
    r.targets.map((t, i) => ({ inlet: r.name, jack: targetId(t), order: i + 1 })),
  );
}

/**
 * The jacks, once each. The selected route's own targets come first in try
 * order, so its cords run straight down; the rest keep first-seen order.
 */
export function jackOrder(
  routes: readonly Route[],
  selected: string | undefined,
): { own: string[]; others: string[] } {
  const own: string[] = [];
  const seen = new Set<string>();
  for (const t of routes.find((r) => r.name === selected)?.targets ?? []) {
    const id = targetId(t);
    if (!seen.has(id)) {
      seen.add(id);
      own.push(id);
    }
  }
  const others: string[] = [];
  for (const r of routes) {
    for (const t of r.targets) {
      const id = targetId(t);
      if (!seen.has(id)) {
        seen.add(id);
        others.push(id);
      }
    }
  }
  return { own, others };
}

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * The tag sits on the flat run-in just before the jack, so the tags of
 * neighbouring jacks are one row apart however many cords share the inlet.
 */
export const TAG_GAP = 30;
const tagAt = (to: Point): Point => ({ x: round(to.x - TAG_GAP), y: round(to.y) });

/** Pure: anchors in, SVG paths out. Links whose anchors are not measured yet are skipped. */
export function computeCords(
  inlets: readonly Anchor[],
  jacks: readonly Anchor[],
  links: readonly Link[],
): PlacedCord[] {
  const inletAt = new Map(inlets.map((a) => [a.id, a]));
  const jackAt = new Map(jacks.map((a) => [a.id, a]));
  const out: PlacedCord[] = [];
  for (const l of links) {
    const a = inletAt.get(l.inlet);
    const b = jackAt.get(l.jack);
    if (!a || !b) continue;
    out.push({
      id: `${l.inlet}#${l.order}`,
      inlet: l.inlet,
      jack: l.jack,
      order: l.order,
      from: { x: a.x, y: a.y },
      to: { x: b.x, y: b.y },
      d: cordPath(a, b),
      labelAt: tagAt(b),
    });
  }
  return out;
}

/** The provider a target belongs to: the part before the first slash. */
export const providerOf = (id: string): string => id.split('/')[0] ?? id;

/** Why a jack shows its lamp. Each reason has its own wording (routes.state.<reason>). */
export type JackReason =
  'ok' | 'unknown' | 'breaker' | 'noKey' | 'allDisabled' | 'allInvalid' | 'allCooling' | 'noUsable';

export interface JackStatus {
  state: LampState;
  reason: JackReason;
}

/**
 * A target's lamp and the true reason for it. Order: a paused breaker first
 * (it comes back by itself); then no key at all; then keys that exist but
 * cannot be used, named by what the provider's keys are actually doing.
 * `keys` is the provider's key list from deep health; without it the reason
 * is the plain "no usable key".
 */
export function jackStatusOf(
  h: Schemas['TargetHealth'] | undefined,
  keys?: readonly Schemas['KeyHealth'][],
): JackStatus {
  if (!h) return { state: 'unknown', reason: 'unknown' };
  if (h.breaker === 'open' || h.breaker === 'half_open') {
    return { state: 'cooling', reason: 'breaker' };
  }
  if (h.keys_total === 0) return { state: 'degraded', reason: 'noKey' };
  if (h.keys_available > 0) return { state: 'ok', reason: 'ok' };
  const states = new Set((keys ?? []).map((k) => k.state));
  if (states.size === 1) {
    if (states.has('disabled')) return { state: 'disabled', reason: 'allDisabled' };
    if (states.has('invalid')) return { state: 'invalid', reason: 'allInvalid' };
    if (states.has('cooling')) return { state: 'cooling', reason: 'allCooling' };
  }
  return { state: 'degraded', reason: 'noUsable' };
}

const TARGET_PATH = /^routes\[(\d+)\]\.targets\[(\d+)\]/;
const ROUTE_PATH = /^routes\[(\d+)\](?:\.(?!targets\b)|$)/;

/** Key of a warning on one target of one route: the route's name and the target's index. */
export const warningKey = (route: string, index: number): string => `${route}#${index}`;

/**
 * Warnings from the lint of the whole config, filed under route + target
 * index. Never by target id: the same target in two routes can warn in one only.
 */
export function targetWarnings(
  routes: readonly Route[],
  problems: readonly Problem[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of problems) {
    const m = TARGET_PATH.exec(p.path ?? '');
    if (!m) continue;
    const r = routes[Number(m[1])];
    const i = Number(m[2]);
    if (!r || !r.targets[i]) continue;
    const k = warningKey(r.name, i);
    const list = out.get(k) ?? [];
    if (!list.includes(p.message)) list.push(p.message);
    out.set(k, list);
  }
  return out;
}

/** Warnings that name a route itself, not one of its targets. */
export function routeWarnings(
  routes: readonly Route[],
  problems: readonly Problem[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of problems) {
    const m = ROUTE_PATH.exec(p.path ?? '');
    const r = m ? routes[Number(m[1])] : undefined;
    if (!r) continue;
    out.set(r.name, [...(out.get(r.name) ?? []), p.message]);
  }
  return out;
}
