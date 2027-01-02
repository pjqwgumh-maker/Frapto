// SPDX-License-Identifier: Apache-2.0

/** How risky an action is. The caller works it out (coding/risk.ts); this file only draws it. */
export type RiskLevel = 'low' | 'medium' | 'high';
export type RiskShape = 'circle' | 'triangle' | 'square';

const SHAPE: Record<RiskLevel, RiskShape> = {
  low: 'circle', // ○ an open ring: nothing to lose
  medium: 'triangle', // △ a point: look twice
  high: 'square', // ■ a filled block: stop and read
};

/**
 * A level this file does not know is drawn as the highest one: the mark may only ever err toward caution.
 * (An own-property check, so `constructor` and `__proto__` are not levels.)
 */
export function riskShapeOf(level: RiskLevel): RiskShape {
  return Object.hasOwn(SHAPE, level) ? SHAPE[level] : 'square';
}

function Shape({ shape }: { shape: RiskShape }) {
  return (
    <svg
      className="fd-risk__shape"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
    >
      {shape === 'circle' && <circle cx="7" cy="7" r="4.75" className="fd-risk__line" />}
      {shape === 'triangle' && <path d="M7 2 12.5 12h-11Z" className="fd-risk__line" />}
      {shape === 'square' && <rect x="2" y="2" width="10" height="10" className="fd-risk__solid" />}
    </svg>
  );
}

/**
 * The risk mark: a shape (ring, triangle, block) and the word for the level, side by side. The word is
 * `label` (already translated, for example "Risk: low"); it is always on screen and always in ink. The
 * colour of the shape only repeats it.
 */
export function Risk(p: { level: RiskLevel; label: string }) {
  const shape = riskShapeOf(p.level);
  const level = Object.hasOwn(SHAPE, p.level) ? p.level : 'high';
  return (
    <span className="fd-risk" data-level={level} data-shape={shape}>
      <Shape shape={shape} />
      <span className="fd-risk__word">{p.label}</span>
    </span>
  );
}
