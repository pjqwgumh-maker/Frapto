// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Mono, Strip, Tick } from '@frapto/ui';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatMs } from '../dashboard/format';
import { tickKind } from '../dashboard/useRecentRequests';
import { classLabel, isKnownClass } from './classLabel';
import { formatStamp, formatWhen } from './format';
import { attemptSummary, sortedAttempts } from './logFilters';

type RequestLog = Schemas['RequestLog'];

/** The reason a failed request ended: its own class, else the last attempt's. */
export function reasonOf(r: RequestLog): string | undefined {
  if (r.class) return r.class;
  const att = sortedAttempts(r);
  return att[att.length - 1]?.class;
}

/**
 * One request as a strip. Everything is delegated to the list (click, arrow keys, the
 * roving tab stop), so a row only re-renders when its own request or state changes:
 * with a long tail, a new row does not redraw the other two thousand.
 */
export const LogRow = memo(function LogRow(p: {
  r: RequestLog;
  selected: boolean;
  roving: boolean;
  lang: string;
}) {
  const { r, lang } = p;
  const { t } = useTranslation();
  const kind = tickKind(r);
  const word = t(`logs.kind.${kind}`);
  const reason = kind === 'failed' ? reasonOf(r) : undefined;
  const trail = kind === 'ok' ? '' : attemptSummary(r);
  const exact = [formatStamp(r.received_at, lang), ' (', r.received_at, ')'].join('');
  return (
    <li className="log-item">
      <Strip
        as="button"
        className="log-row"
        selected={p.selected}
        tabIndex={p.roving ? 0 : -1}
        data-log-id={r.id}
        data-kind={kind}
      >
        <span className="log-row__kind">
          <span aria-hidden="true">
            <Tick kind={kind} label={word} />
          </span>
          <span>{word}</span>
        </span>
        <time className="fr-mono log-row__time" dateTime={r.received_at} title={exact}>
          {formatWhen(r.received_at, lang)}
        </time>
        <Mono className="log-row__route">{r.route}</Mono>
        {r.target ? (
          <Mono className="log-row__target">{r.target}</Mono>
        ) : (
          <span className="log-row__target log-row__target--none">{t('logs.row.none')}</span>
        )}
        <Mono className="log-row__status">{r.status}</Mono>
        <Mono className="log-row__ms">{formatMs(r.latency_ms, lang)}</Mono>
        {(reason !== undefined || trail !== '' || kind === 'failed') && (
          <span className="log-row__why">
            {kind === 'failed' && <strong>{classLabel(t, reason)}</strong>}
            {reason && !isKnownClass(reason) && <Mono>{reason}</Mono>}
            {trail !== '' && <Mono className="log-row__trail">{trail}</Mono>}
          </span>
        )}
      </Strip>
    </li>
  );
});
