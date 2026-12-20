// SPDX-License-Identifier: Apache-2.0
import { Cord, type CordState, type LampState } from '@frapto/ui';
import type { PlacedCord } from './layout';

// Anything that is not ready (and not merely unchecked) is drawn as a resting cord.
const readyStates: readonly LampState[] = ['ok', 'unknown'];

/**
 * The cords, behind the text and out of the way of the pointer. Every cord is
 * one route's link to one target. The selected route is drawn last and thick;
 * the others stay as thin, faint wiring so shared targets read as crossings.
 * Nothing here is the only carrier of a fact: order and state are in the list.
 */
export function CordLayer(p: {
  cords: PlacedCord[];
  routes: string[];
  selected: string;
  stateOf: (jack: string) => LampState;
  draw: boolean;
}) {
  // Dimmed routes first, the selected one on top.
  const groups = [...p.routes.filter((n) => n !== p.selected), p.selected];
  return (
    <svg className="pb-cords" aria-hidden="true" focusable="false">
      {groups.map((name) => {
        const mine = p.cords.filter((c) => c.inlet === name);
        if (mine.length === 0) return null;
        const sel = name === p.selected;
        return (
          <g
            key={`${name}:${sel}`}
            className="pb-cordgroup"
            data-route-cords={name}
            data-dim={sel ? undefined : 'true'}
            data-draw={sel && p.draw ? 'true' : undefined}
            data-dense={mine.length > 10 ? 'true' : undefined}
          >
            {mine.map((c) => {
              const resting = !readyStates.includes(p.stateOf(c.jack));
              const state: CordState = !sel ? 'idle' : resting ? 'resting' : 'active';
              return (
                <g key={c.id}>
                  {sel && <path className="pb-halo" d={c.d} fill="none" pathLength="100" />}
                  <Cord from={c.from} to={c.to} state={state} />
                </g>
              );
            })}
            {sel &&
              mine.map((c) => {
                const resting = !readyStates.includes(p.stateOf(c.jack));
                return (
                  <g
                    key={`tag-${c.id}`}
                    className="pb-tag"
                    data-state={resting ? 'resting' : 'active'}
                    transform={`translate(${c.labelAt.x} ${c.labelAt.y})`}
                  >
                    <rect x="-12" y="-10" width="24" height="20" rx="3" />
                    <text textAnchor="middle" dominantBaseline="central">
                      {c.order}
                    </text>
                  </g>
                );
              })}
          </g>
        );
      })}
    </svg>
  );
}
