// SPDX-License-Identifier: Apache-2.0
import { Cord, type CordState, type LampState } from '@frapto/ui';
import type { JackSim, PlacedCord } from './layout';

// Anything that is not ready (and not merely unchecked) is drawn as a resting cord.
const readyStates: readonly LampState[] = ['ok', 'unknown'];

/** What a replay says about a cord of the selected route: its target's part in it, or `none` (not in the answer). */
export type CordSim = JackSim | 'none';

/**
 * The cords, behind the text and out of the way of the pointer. Every cord is
 * one route's link to one target. The selected route is drawn last and thick;
 * the others stay as thin, faint wiring so shared targets read as crossings.
 * Nothing here is the only carrier of a fact: order and state are in the list.
 *
 * With `sim` (a replay of the selected route) the cords follow the answer instead of the lamps:
 * a cord waits dark until the replay reaches it, then lights in Brass with the number it is tried
 * at, or, if the target is held back, rests in Cord blue with a slashed-circle in its tag.
 */
export function CordLayer(p: {
  cords: PlacedCord[];
  routes: string[];
  selected: string;
  stateOf: (jack: string) => LampState;
  draw: boolean;
  sim?: ReadonlyMap<string, CordSim> | undefined;
}) {
  // Dimmed routes first, the selected one on top.
  const groups = [...p.routes.filter((n) => n !== p.selected), p.selected];
  return (
    <svg className="pb-cords" aria-hidden="true" focusable="false">
      {groups.map((name) => {
        const mine = p.cords.filter((c) => c.inlet === name);
        if (mine.length === 0) return null;
        const sel = name === p.selected;
        const sims = sel ? p.sim : undefined;
        const simOf = (id: string): CordSim => sims?.get(id) ?? 'none';
        return (
          <g
            key={`${name}:${sel}`}
            className="pb-cordgroup"
            data-route-cords={name}
            data-dim={sel ? undefined : 'true'}
            data-draw={sel && p.draw ? 'true' : undefined}
            data-dense={mine.length > 10 ? 'true' : undefined}
            data-replay={sims ? 'true' : undefined}
          >
            {mine.map((c) => {
              const resting = !readyStates.includes(p.stateOf(c.jack));
              let state: CordState = !sel ? 'idle' : resting ? 'resting' : 'active';
              let attr: string | undefined;
              let fresh = false;
              if (sims) {
                const s = simOf(c.id);
                if (s === 'none') {
                  state = 'idle';
                  attr = 'none';
                } else if (!s.lit) {
                  state = 'idle';
                  attr = 'off';
                } else {
                  state = s.visual === 'skipped' ? 'resting' : 'active';
                  attr = s.visual;
                  fresh = s.fresh;
                }
              }
              return (
                <g
                  key={c.id}
                  className="pb-simcord"
                  data-cord={c.id}
                  data-sim={attr}
                  data-fresh={fresh ? 'true' : undefined}
                >
                  {sel && <path className="pb-halo" d={c.d} fill="none" pathLength="100" />}
                  <Cord from={c.from} to={c.to} state={state} />
                </g>
              );
            })}
            {sel &&
              mine.map((c) => {
                if (sims) {
                  const s = simOf(c.id);
                  return s !== 'none' && s.lit ? (
                    <SimTag key={`tag-${c.id}`} cord={c} sim={s} />
                  ) : null;
                }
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

/**
 * The tag of a lit cord: the number it is tried at. Held back: a slashed circle beside the number,
 * Cord blue and dashed. Where a request goes first: a filled tag (ink), so it differs by form too.
 */
function SimTag(p: { cord: PlacedCord; sim: JackSim }) {
  const { cord, sim } = p;
  const skipped = sim.visual === 'skipped';
  const w = skipped ? 42 : 26;
  return (
    <g
      className="pb-tag pb-tag--sim"
      data-cord-tag={cord.id}
      data-state={skipped ? 'resting' : 'active'}
      data-first={sim.first ? 'true' : undefined}
      transform={`translate(${cord.labelAt.x} ${cord.labelAt.y})`}
    >
      <rect x={-w + 14} y="-10" width={w} height="20" rx="3" />
      {skipped && (
        <g data-shape="skipped" className="pb-tag__glyph" transform="translate(-20 0)">
          <circle r="5.25" fill="none" strokeWidth="1.5" />
          <path d="M-3.6 3.6l7.2-7.2" strokeWidth="1.5" />
        </g>
      )}
      <text x={skipped ? 3 : 1} textAnchor="middle" dominantBaseline="central">
        {sim.n}
      </text>
    </g>
  );
}
