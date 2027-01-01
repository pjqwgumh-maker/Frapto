// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Mono, Strip, Tick } from '@frapto/ui';
import { memo, type CSSProperties } from 'react';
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
 * One request as a strip, a fixed height (`--log-row-h`) so the list can be windowed: a row
 * sits at `--i` rows from the top of the list, and says where it is (`aria-posinset` of
 * `aria-setsize`) because most of the list is not in the DOM. Everything else is delegated
 * to the list (click, arrow keys, the roving tab stop). A long name is cut with an ellipsis
 * in the row (its `title` and the detail have all of it).
 */
export const LogRow = memo(function LogRow(p: {
  r: RequestLog;
  selected: boolean;
  roving: boolean;
  lang: string;
  /** Position in the whole list, 0-based, and how many rows the list has. */
  index: number;
  size: number;
}) {
  const { r, lang } = p;
  const { t } = useTranslation();
  const kind = tickKind(r);
  const word = t(`logs.kind.${kind}`);
  const reason = kind === 'failed' ? reasonOf(r) : undefined;
  const trail = kind === 'ok' ? '' : attemptSummary(r);
  const exact = [formatStamp(r.received_at, lang), ' (', r.received_at, ')'].join('');
  const whyText =
    kind === 'failed' || trail !== ''
      ? [
          kind === 'failed' ? classLabel(t, reason) : '',
          reason && !isKnownClass(reason) ? reason : '',
          trail,
        ]
          .filter((x) => x !== '')
          .join(' ')
      : '';
  return (
    <li
      className="log-item"
      data-index={p.index}
      data-last={p.index === p.size - 1 ? 'true' : undefined}
      aria-posinset={p.index + 1}
      aria-setsize={p.size}
      style={{ '--i': p.index } as CSSProperties}
    >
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
        <Mono className="log-row__route" title={r.route}>
          {r.route}
        </Mono>
        {r.target ? (
          <Mono className="log-row__target" title={r.target}>
            {r.target}
          </Mono>
        ) : (
          <span className="log-row__target log-row__target--none" title={t('logs.row.none')}>
            {t('logs.row.none')}
          </span>
        )}
        <Mono className="log-row__status">{r.status}</Mono>
        <Mono className="log-row__ms">{formatMs(r.latency_ms, lang)}</Mono>
        {(reason !== undefined || trail !== '' || kind === 'failed') && (
          <span className="log-row__why" title={whyText}>
            {kind === 'failed' && (
              <strong title={classLabel(t, reason)}>{classLabel(t, reason)}</strong>
            )}
            {reason && !isKnownClass(reason) && <Mono title={reason}>{reason}</Mono>}
            {trail !== '' && (
              <Mono className="log-row__trail" title={trail}>
                {trail}
              </Mono>
            )}
          </span>
        )}
      </Strip>
    </li>
  );
});
