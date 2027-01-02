// SPDX-License-Identifier: Apache-2.0
import type { EntryStatus } from '../store/types';
import type { TurnStatus } from '../chat/turn';
import { useReducedMotion } from './useReducedMotion';

/**
 * What the line in the margin looks like. Each is a different drawing, so the state never rests on colour.
 * `held` and `returned` are the two of a piece of work (Phase 4b): the line stops at a gate while a person
 * decides, and the line turns back on itself when the person said no.
 */
export type CordShape = 'solid' | 'flowing' | 'cut' | 'unknown' | 'held' | 'returned';

/** The states of a call (4a) and of a piece of work that waits for a person's answer or was turned back. */
export type CordState = TurnStatus | EntryStatus | 'approving' | 'rejected';

const SHAPE: Record<CordState, CordShape> = {
  idle: 'solid',
  complete: 'solid', // ║ two wires, unbroken
  waiting: 'flowing', // ┆ dots running down the line
  streaming: 'flowing',
  pending: 'flowing',
  partial: 'cut', // ╎ ╳ the line stops at a cross
  stopped: 'cut',
  failed: 'cut',
  unknown: 'unknown', // a dashed line with a question mark in it
  approving: 'held', // ┬ two wires that end at a bar: waiting at the gate
  rejected: 'returned', // ∩ two wires joined by a turn, an arrow going back up
};

/** A state this file does not know is drawn as `unknown` (never as a finished line). */
export function cordShapeOf(state: CordState): CordShape {
  return Object.hasOwn(SHAPE, state) ? SHAPE[state] : 'unknown';
}

const W = 16; // the drawing is 16px wide; its height is the height of the entry
const X = W / 2;

/** A cross (no text, so it cannot be clipped by a missing font): where the line was cut. */
function Break({ y }: { y: string }) {
  return (
    <svg data-part="break" x="0" y={y} width={W} height="1" overflow="visible">
      <path d="M2.75 -5.25 13.25 5.25 M13.25 -5.25 2.75 5.25" className="fd-cord__mark" />
    </svg>
  );
}

/** A question mark on a patch of paper that interrupts the dashed line. */
function Query({ y }: { y: string }) {
  return (
    <svg data-part="query" x="0" y={y} width={W} height="1" overflow="visible">
      <rect x="0" y="-13" width="16" height="26" className="fd-cord__paper" />
      <path
        d="M4.4 -5.2a3.7 3.7 0 1 1 5.4 3.3c-1.2.7-1.8 1.4-1.8 3"
        className="fd-cord__mark fd-cord__mark--thin"
      />
      <path d="M8 7.4v.2" className="fd-cord__mark fd-cord__mark--thin" />
    </svg>
  );
}

/** A bar across the wires, a hand's width above the bottom: the line goes no further until a person says so. */
function Gate() {
  return (
    <svg data-part="gate" x="0" y="100%" width={W} height="1" overflow="visible">
      <rect x="0" y="-11" width={W} height="11" className="fd-cord__paper" />
      <path d="M1.5 -12.5H14.5" className="fd-cord__bar" />
      <path d="M4.5 -4.5H4.6 M11.4 -4.5H11.5" className="fd-cord__hole" />
    </svg>
  );
}

/** The two wires are joined by a turn at the bottom and an arrowhead points back up the right one. */
function Turn() {
  return (
    <svg data-part="turn" x="0" y="100%" width={W} height="1" overflow="visible">
      <rect x="0" y="-44" width={W} height="44" className="fd-cord__paper" />
      <path d={`M${X - 3} -44V-14a3 3 0 0 0 6 0V-44`} className="fd-cord__turn" />
      <path d={`M${X + 3} -30 ${X + 6.6} -23.4H${X - 0.6}Z`} className="fd-cord__head" />
    </svg>
  );
}

function Drawing({ shape }: { shape: CordShape }) {
  return (
    <svg className="fd-cord__line" width={W} height="100%" aria-hidden="true" focusable="false">
      {shape === 'solid' && (
        <>
          <line data-part="wire" className="fd-cord__wire" x1={X - 3} x2={X - 3} y1="0" y2="100%" />
          <line data-part="wire" className="fd-cord__wire" x1={X + 3} x2={X + 3} y1="0" y2="100%" />
        </>
      )}
      {shape === 'flowing' && (
        <line data-part="dots" className="fd-cord__dots" x1={X} x2={X} y1="0" y2="100%" />
      )}
      {shape === 'cut' && (
        <>
          <line data-part="wire" className="fd-cord__wire" x1={X - 3} x2={X - 3} y1="0" y2="100%" />
          <line data-part="wire" className="fd-cord__wire" x1={X + 3} x2={X + 3} y1="0" y2="100%" />
          {/* The break is measured from the bottom, so a tall entry has an unbroken line down to the
              cross and a short dotted tail, not a gap that grows with the entry. A patch of paper hides
              the end of the wires and the cross and the tail are drawn on it. */}
          <svg data-part="tail" x="0" y="100%" width={W} height="1" overflow="visible">
            <rect x="0" y="-44" width={W} height="44" className="fd-cord__paper" />
            <Break y="-32" />
            <line data-part="stub" className="fd-cord__stub" x1={X} x2={X} y1="-18" y2="0" />
          </svg>
        </>
      )}
      {(shape === 'held' || shape === 'returned') && (
        <>
          <line data-part="wire" className="fd-cord__wire" x1={X - 3} x2={X - 3} y1="0" y2="100%" />
          <line data-part="wire" className="fd-cord__wire" x1={X + 3} x2={X + 3} y1="0" y2="100%" />
          {shape === 'held' ? <Gate /> : <Turn />}
        </>
      )}
      {shape === 'unknown' && (
        <>
          <line data-part="dashes" className="fd-cord__dashes" x1={X} x2={X} y1="0" y2="100%" />
          <Query y="50%" />
        </>
      )}
    </svg>
  );
}

/**
 * The cord in the margin of an entry: the shape of the line is the state of the call. `label` is the word
 * for it, already translated, and it is always on screen beside the line.
 * Motion is a line drawn once when a call starts and dots running down it while it is answering; both stop
 * under prefers-reduced-motion, and the dotted line is still a different drawing from the others.
 */
export function Cord(p: { state: CordState; label: string }) {
  const shape = cordShapeOf(p.state);
  const reduce = useReducedMotion();
  return (
    <span
      className="fd-cord"
      data-shape={shape}
      data-state={p.state}
      data-motion={reduce ? 'reduce' : 'full'}
    >
      <Drawing shape={shape} />
      <span className="fd-cord__word">{p.label}</span>
    </span>
  );
}
