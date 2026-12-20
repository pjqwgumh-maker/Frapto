// SPDX-License-Identifier: Apache-2.0
export type LampState = 'ok' | 'cooling' | 'invalid' | 'disabled' | 'down' | 'degraded' | 'unknown';

export const lampStates: readonly LampState[] = [
  'ok',
  'cooling',
  'invalid',
  'disabled',
  'down',
  'degraded',
  'unknown',
];

type Shape = 'solid' | 'half' | 'cross' | 'ring' | 'bar' | 'bang' | 'dashed';

const shapeOf: Record<LampState, Shape> = {
  ok: 'solid', // ●
  cooling: 'half', // ◐
  invalid: 'cross', // ×
  disabled: 'ring', // ○
  down: 'bar', // filled with a bar
  degraded: 'bang', // ring with a mark
  unknown: 'dashed', // dashed ring
};

function Shape({ shape }: { shape: Shape }) {
  const c = 8;
  return (
    <svg
      className="fr-lamp__shape"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      data-shape={shape}
      aria-hidden="true"
      focusable="false"
    >
      {shape === 'solid' && <circle cx={c} cy={c} r="6" fill="currentColor" />}
      {shape === 'half' && (
        <>
          <circle cx={c} cy={c} r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 2.75a5.25 5.25 0 0 0 0 10.5z" fill="currentColor" />
        </>
      )}
      {shape === 'cross' && (
        <>
          <circle cx={c} cy={c} r="6" fill="currentColor" />
          <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="var(--on-lamp-red)" strokeWidth="1.75" />
        </>
      )}
      {shape === 'ring' && (
        <circle cx={c} cy={c} r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      )}
      {shape === 'bar' && (
        <>
          <circle cx={c} cy={c} r="6" fill="currentColor" />
          <path d="M4.75 8h6.5" stroke="var(--on-lamp-red)" strokeWidth="1.75" />
        </>
      )}
      {shape === 'bang' && (
        <>
          <circle cx={c} cy={c} r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 4.75v3.5" stroke="currentColor" strokeWidth="1.75" />
          <path d="M8 10v1.5" stroke="currentColor" strokeWidth="1.75" />
        </>
      )}
      {shape === 'dashed' && (
        <circle
          cx={c}
          cy={c}
          r="5.25"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.2 2"
        />
      )}
    </svg>
  );
}

/**
 * A lamp is a shape plus a word. The colour is a third, redundant signal.
 * `label` is already translated by the caller (ui has no i18n of its own).
 * `compact` hides the word visually but keeps it for assistive technology.
 */
export function Lamp(p: { state: LampState; label: string; compact?: boolean }) {
  return (
    <span
      className="fr-lamp"
      data-state={p.state}
      data-compact={p.compact ? 'true' : undefined}
      title={p.compact ? p.label : undefined}
    >
      <Shape shape={shapeOf[p.state]} />
      <span className={p.compact ? 'fr-lamp__label fr-sr' : 'fr-lamp__label'}>{p.label}</span>
    </span>
  );
}
