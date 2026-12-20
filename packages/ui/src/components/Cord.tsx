// SPDX-License-Identifier: Apache-2.0
export type Point = { x: number; y: number };
export type CordState = 'idle' | 'active' | 'resting';

const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Cubic Bezier with horizontal tangents at both ends: the cord leaves the jack
 * flat and arrives flat. The handle is half the horizontal run, but never
 * shorter than 40 so a cord between two jacks in one column still bows out.
 */
export function cordPath(from: Point, to: Point): string {
  const handle = Math.max(40, Math.abs(to.x - from.x) / 2);
  const c1x = round(from.x + handle);
  const c2x = round(to.x - handle);
  return `M${round(from.x)} ${round(from.y)} C${c1x} ${round(from.y)} ${c2x} ${round(to.y)} ${round(to.x)} ${round(to.y)}`;
}

/**
 * A cord between two jacks. Renders inside a parent <svg>. Only geometry and
 * state here; the staged light-up animation belongs to the route screen.
 * idle: Brass, thin. active: Brass, thick. resting (cooling or paused
 * target): Cord blue, dashed and faint.
 */
export function Cord(p: { from: Point; to: Point; state: CordState; label?: string }) {
  return (
    <g className="fr-cord" data-state={p.state}>
      {p.label && <title>{p.label}</title>}
      <path
        className="fr-cord__line"
        d={cordPath(p.from, p.to)}
        fill="none"
        strokeDasharray={p.state === 'resting' ? '6 5' : undefined}
      />
      <rect
        className="fr-cord__plug"
        x={p.from.x - 3}
        y={p.from.y - 4}
        width="6"
        height="8"
        rx="1"
      />
      <rect className="fr-cord__plug" x={p.to.x - 3} y={p.to.y - 4} width="6" height="8" rx="1" />
    </g>
  );
}
