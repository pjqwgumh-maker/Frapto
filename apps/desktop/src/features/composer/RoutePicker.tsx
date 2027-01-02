// SPDX-License-Identifier: Apache-2.0
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { NAME_PATTERN } from '../../chat/stamp';
import { AUTO_ROUTE, isOfferable, routeModel, type RoutesStatus } from './useRoutes';

const wellFormed = (s: string): boolean => NAME_PATTERN.test(s);

/** The word on an option: the route's own name for `route:<name>`, otherwise the value itself. */
const nameOf = (value: string): string => (value.startsWith('route:') ? value.slice(6) : value);

function Glyph({ kind }: { kind: 'cross' | 'wait' }) {
  return (
    <svg
      className="fd-route__glyph"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph={kind}
    >
      {kind === 'cross' ? (
        <>
          <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M4.75 4.75l4.5 4.5M9.25 4.75l-4.5 4.5" stroke="currentColor" strokeWidth="1.5" />
        </>
      ) : (
        <circle
          cx="7"
          cy="7"
          r="5.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.5 2.5"
        />
      )}
    </svg>
  );
}

/**
 * Which route the next message goes to: `frapto/auto` first, then each route the relay offers as
 * `route:<name>` (plan D7). Every name is checked against the plan's form before it is an option, and it is
 * set as text: a name the relay made up can neither add markup nor reach the screen in another shape.
 * The route already chosen is kept in the list even when the relay no longer offers it (marked in words),
 * so the screen never shows a route other than the one that will be used. A list that could not be read
 * says so in a fixed sentence and leaves `frapto/auto`, which needs no list.
 */
export function RoutePicker(p: {
  /** The model name in use: `frapto/auto` or `route:<name>`. */
  value: string;
  /** Names of the relay's routes (without the `route:` prefix). */
  routes: readonly string[];
  onChange: (value: string) => void;
  disabled?: boolean;
  status?: RoutesStatus;
}) {
  const { t } = useTranslation();
  const id = useId();
  const statusId = useId();

  const offered = [...new Set(p.routes.filter(isOfferable).map(routeModel))].filter(
    (v) => v !== AUTO_ROUTE,
  );
  // A value that is not well formed is not shown: the select stands on frapto/auto.
  const value = wellFormed(p.value) ? p.value : AUTO_ROUTE;
  const missing = value !== AUTO_ROUTE && !offered.includes(value);
  const status = p.status === 'loading' || p.status === 'failed' ? p.status : undefined;

  return (
    <div className="fd-route">
      <label className="fd-route__label" htmlFor={id}>
        {t('composer.routeLabel')}
      </label>
      <select
        id={id}
        className="fd-route__select fr-mono"
        value={value}
        disabled={p.disabled === true}
        aria-describedby={status ? statusId : undefined}
        onChange={(e) => p.onChange(e.currentTarget.value)}
      >
        <option value={AUTO_ROUTE}>{AUTO_ROUTE}</option>
        {offered.map((v) => (
          <option key={v} value={v}>
            {nameOf(v)}
          </option>
        ))}
        {missing && (
          <option value={value}>{t('composer.routeMissing', { name: nameOf(value) })}</option>
        )}
      </select>
      {status && (
        <span id={statusId} className="fd-route__status" data-status={status}>
          <Glyph kind={status === 'failed' ? 'cross' : 'wait'} />
          {status === 'failed'
            ? t('composer.routesFailed', { auto: AUTO_ROUTE })
            : t('composer.routesLoading')}
        </span>
      )}
    </div>
  );
}
