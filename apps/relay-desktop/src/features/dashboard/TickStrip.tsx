// SPDX-License-Identifier: Apache-2.0
import { useDedupedLive } from '../../app/live/announcer';
import type { Schemas } from '@frapto/api-client';
import { Button, EmptyState, Mono, Tick } from '@frapto/ui';
import type { TFunction } from 'i18next';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ReadErrorState } from '../../app/ReadErrorState';
import { formatClock, formatMs } from './format';
import { neighborInWrap, type WrapRect } from './neighborInWrap';
import { tickKind, useRecentRequests } from './useRecentRequests';
import { useThrottled } from './useThrottled';

type RequestLog = Schemas['RequestLog'];

/** The summary is read out at most this often. The shell already announces new requests. */
const ANNOUNCE_MS = 1000;

function tickName(t: TFunction, r: RequestLog): string {
  const kind = tickKind(r);
  return t(`dashboard.tick.${kind}`, { route: r.route, target: r.target, status: r.status });
}

function Detail({ r }: { r: RequestLog }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const kind = tickKind(r);
  const lang = i18n.language;
  const showAttempts = r.attempts.length > 1 || kind === 'failed';
  return (
    <div className="dash-detail" data-kind={kind}>
      <p className="dash-detail__result">
        <span aria-hidden="true">
          <Tick kind={kind} label={t(`dashboard.kind.${kind}`)} />
        </span>
        <strong>
          {kind === 'failed'
            ? t('dashboard.detail.failedWith', { status: r.status })
            : t(`dashboard.kind.${kind}`)}
        </strong>
      </p>
      <dl className="dash-detail__facts">
        <div>
          <dt>{t('dashboard.detail.route')}</dt>
          <dd>
            <Mono>{r.route}</Mono>
          </dd>
        </div>
        <div>
          <dt>{t('dashboard.detail.target')}</dt>
          <dd>
            <Mono>{r.target || t('dashboard.detail.noTarget')}</Mono>
          </dd>
        </div>
        <div>
          <dt>{t('dashboard.detail.time')}</dt>
          <dd>
            <Mono>{formatClock(r.received_at, lang)}</Mono>
          </dd>
        </div>
        <div>
          <dt>{t('dashboard.detail.latency')}</dt>
          <dd>
            <Mono>{formatMs(r.latency_ms, lang)}</Mono>
          </dd>
        </div>
        {r.class && (
          <div>
            <dt>{t('dashboard.detail.reason')}</dt>
            <dd>
              <Mono>{r.class}</Mono>
            </dd>
          </div>
        )}
      </dl>
      {showAttempts && r.attempts.length > 0 && (
        <div className="dash-detail__attempts">
          <h3 className="dash-detail__sub">{t('dashboard.detail.attempts')}</h3>
          <ol>
            {r.attempts.map((a) => (
              <li key={a.seq}>
                <Mono>{a.target}</Mono>
                <Mono className="dash-detail__key">{a.key_name}</Mono>
                <span className="dash-detail__class" data-failed={a.class ? 'true' : undefined}>
                  {a.class ? <Mono>{a.class}</Mono> : t('dashboard.detail.served')}
                </span>
                <Mono className="dash-detail__ms">{formatMs(a.duration_ms, lang)}</Mono>
              </li>
            ))}
          </ol>
        </div>
      )}
      <Button variant="secondary" onClick={() => navigate(`/logs/${encodeURIComponent(r.id)}`)}>
        {t('dashboard.detail.open')}
      </Button>
    </div>
  );
}

/**
 * One tick per request, oldest on the left. The strip is one tab stop; the
 * arrow keys move along it (roving focus), and the request under the focus or
 * pointer is described in the panel below. Enter opens it in Logs.
 */
export function TickStrip() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { requests, query } = useRecentRequests();
  const detailId = useId();
  const ordered = [...requests].reverse(); // oldest first
  const [focused, setFocused] = useState<string | null>(null);
  // Whichever of keyboard and pointer was used last decides what the panel describes.
  const [viaKey, setViaKey] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLButtonElement>());

  const counts = { failed: 0, fallback: 0 };
  for (const r of requests) {
    const k = tickKind(r);
    if (k === 'failed') counts.failed++;
    else if (k === 'fallback') counts.fallback++;
  }
  const served = requests.length - counts.failed - counts.fallback;
  // Announce only a change in the failed/fallback counts (never a running total,
  // never what was already there on load), and at most once a second.
  const baseline = useRef<string | null>(null);
  const countsKey = `${counts.failed}/${counts.fallback}`;
  if (baseline.current === null && !query.isPending) baseline.current = countsKey;
  const announced = useThrottled(
    baseline.current === null || baseline.current === countsKey
      ? ''
      : t('dashboard.requests.summary', counts),
    ANNOUNCE_MS,
  );

  const spokenOnce = useDedupedLive(announced);

  if (query.isPending) {
    return <p className="dash-loading">{t('dashboard.loading')}</p>;
  }
  if (query.isError && !query.data && requests.length === 0) {
    return (
      <ReadErrorState
        error={query.error}
        title={t('dashboard.error.title')}
        body={t('dashboard.error.body')}
        retryLabel={t('dashboard.error.retry')}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (requests.length === 0) {
    return (
      <EmptyState
        title={t('dashboard.requests.empty.title')}
        body={t('dashboard.requests.empty.body')}
        action={
          <Button variant="primary" onClick={() => navigate('/test')}>
            {t('dashboard.requests.empty.action')}
          </Button>
        }
      />
    );
  }

  const newest = requests[0] as RequestLog;
  const oldest = requests[requests.length - 1] as RequestLog;
  const roving = focused && ordered.some((r) => r.id === focused) ? focused : newest.id;
  const shownId = (viaKey ? null : hovered) ?? focused ?? newest.id;
  const shown = requests.find((r) => r.id === shownId) ?? newest;

  const move = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let to = index;
    if (e.key === 'ArrowLeft') to = index - 1;
    else if (e.key === 'ArrowRight') to = index + 1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = ordered.length - 1;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // The strip wraps: Up and Down go to the row the eye sees above or below.
      const rects = ordered.map((r): WrapRect => {
        const li = refs.current.get(r.id)?.parentElement;
        return { top: li?.offsetTop ?? 0, left: li?.offsetLeft ?? 0, width: li?.offsetWidth ?? 0 };
      });
      to = neighborInWrap(rects, index, e.key === 'ArrowUp' ? 'up' : 'down');
    } else return;
    e.preventDefault();
    const target = ordered[Math.min(Math.max(to, 0), ordered.length - 1)];
    if (target) refs.current.get(target.id)?.focus();
  };

  return (
    <div className="dash-ticks">
      <div className="dash-ticks__rail">
        <ul className="dash-ticks__list" aria-label={t('dashboard.requests.label')}>
          {ordered.map((r, i) => (
            <li key={r.id}>
              <button
                type="button"
                className="dash-tick"
                data-kind={tickKind(r)}
                data-current={r.id === shown.id ? 'true' : undefined}
                data-newest={r.id === newest.id ? 'true' : undefined}
                tabIndex={r.id === roving ? 0 : -1}
                aria-label={tickName(t, r)}
                aria-describedby={r.id === shown.id ? detailId : undefined}
                ref={(el) => {
                  if (el) refs.current.set(r.id, el);
                  else refs.current.delete(r.id);
                }}
                onFocus={() => setFocused(r.id)}
                onMouseEnter={() => {
                  setViaKey(false);
                  setHovered(r.id);
                }}
                onMouseLeave={() => setHovered(null)}
                onKeyDown={(e) => {
                  setViaKey(true);
                  move(e, i);
                }}
                onClick={() => navigate(`/logs/${encodeURIComponent(r.id)}`)}
              >
                <Tick kind={tickKind(r)} label={tickName(t, r)} />
              </button>
            </li>
          ))}
        </ul>
        <p className="dash-ticks__axis" aria-hidden="true">
          <Mono>{formatClock(oldest.received_at, i18n.language)}</Mono>
          <Mono>{formatClock(newest.received_at, i18n.language)}</Mono>
        </p>
      </div>
      <ul className="dash-legend">
        {(
          [
            ['ok', served],
            ['fallback', counts.fallback],
            ['failed', counts.failed],
          ] as const
        ).map(([kind, n]) => (
          <li key={kind}>
            <span aria-hidden="true">
              <Tick kind={kind} label={t(`dashboard.kind.${kind}`)} />
            </span>
            <span>
              {t(`dashboard.kind.${kind}`)} <Mono>{n}</Mono>
            </span>
          </li>
        ))}
      </ul>
      <div id={detailId} className="dash-detail-wrap">
        <Detail r={shown} />
      </div>
      <div className="fr-sr" role="status" aria-live="polite" aria-atomic="true">
        {spokenOnce}
      </div>
    </div>
  );
}
