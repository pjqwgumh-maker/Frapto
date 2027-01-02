// SPDX-License-Identifier: Apache-2.0
import { NAME_PATTERN, type FallbackReason, type Stamp as StampData } from '../chat/stamp';

export interface StampLabels {
  /** Said to screen readers before the route name and before the target name. */
  route: string;
  target: string;
  attempts: (n: number) => string;
  /** `seconds` is already formatted, e.g. "1.8". */
  elapsed: (seconds: string) => string;
  /** One fixed phrase per reason. What the relay sent is never shown. */
  fallback: Record<FallbackReason, string>;
}

const REASONS: readonly FallbackReason[] = [
  'rate_limited',
  'timeout',
  'upstream_error',
  'unavailable',
  'other',
];

/** Anything that is not exactly one of the known reasons reads as "other" (it never reaches the screen). */
function reasonOf(v: unknown): FallbackReason {
  return REASONS.find((r) => r === v) ?? 'other';
}

function name(v: unknown): string | undefined {
  return typeof v === 'string' && NAME_PATTERN.test(v) ? v : undefined;
}

function Arrow() {
  return (
    <svg
      className="fd-stamp__arrow"
      width="14"
      height="10"
      viewBox="0 0 14 10"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M0 5h12M8.5 1.5 12.5 5l-4 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
      />
    </svg>
  );
}

/**
 * Where the answer came from: route, then target, how many attempts, why it fell back, how long it took.
 * A line, not a box: a short brass mark at its start and Mono for the names. These are facts from the relay's
 * headers, so the names are checked again here and the reason is one of a closed set of phrases.
 */
export function Stamp(p: { stamp: StampData; elapsedMs?: number; labels: StampLabels }) {
  const route = name(p.stamp.route);
  const target = name(p.stamp.target);
  const attempts =
    typeof p.stamp.attempts === 'number' && Number.isFinite(p.stamp.attempts)
      ? Math.max(1, Math.floor(p.stamp.attempts))
      : undefined;
  const reason =
    p.stamp.fallbackReason === undefined ? undefined : reasonOf(p.stamp.fallbackReason);
  const seconds =
    typeof p.elapsedMs === 'number' && Number.isFinite(p.elapsedMs) && p.elapsedMs >= 0
      ? (p.elapsedMs / 1000).toFixed(1)
      : undefined;
  if (!route && !target && attempts === undefined && !reason && seconds === undefined) return null;
  const { labels } = p;
  return (
    <p className="fd-stamp">
      {route && (
        <span className="fd-stamp__part">
          <span className="fr-sr">{labels.route}</span>
          <span className="fr-mono fd-stamp__name">{route}</span>
        </span>
      )}
      {route && target && <Arrow />}
      {target && (
        <span className="fd-stamp__part">
          <span className="fr-sr">{labels.target}</span>
          <span className="fr-mono fd-stamp__name">{target}</span>
        </span>
      )}
      {attempts !== undefined && <span className="fr-mono">{labels.attempts(attempts)}</span>}
      {reason && <span className="fd-stamp__reason">{labels.fallback[reason]}</span>}
      {seconds !== undefined && <span className="fr-mono">{labels.elapsed(seconds)}</span>}
    </p>
  );
}
