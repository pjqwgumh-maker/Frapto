// SPDX-License-Identifier: Apache-2.0
import { useDedupedLive } from '../../app/live/announcer';
import { Banner, Button, EmptyState, Field, Lamp, controlClass, type LampState } from '@frapto/ui';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { useHealthDeep } from '../../app/queries/useAdmin';
import { useThrottled } from '../dashboard/useThrottled';
import { LogDetail } from './LogDetail';
import { LogRow } from './LogRow';
import { isFiltered, LOG_MAX, LOG_SERVER_MAX, noFilters, type LogFilters } from './logFilters';
import { useLogs } from './useLogs';
import { useWindowedRows } from './useWindowedRows';
import { DEFAULT_ROW_H } from './window';
import './logs.css';

/** Scrolled further than this from the top counts as reading. */
const READING_PX = 48;
const ANNOUNCE_MS = 1000;

type LiveKind = 'live' | 'paused' | 'reading' | 'stale' | 'connecting';
const lampOf: Record<LiveKind, LampState> = {
  live: 'ok',
  paused: 'cooling',
  reading: 'cooling',
  stale: 'unknown',
  connecting: 'unknown',
};

function useScrolledAway(): boolean {
  const [away, setAway] = useState(false);
  useEffect(() => {
    const read = () => setAway((window.scrollY ?? 0) > READING_PX);
    read();
    window.addEventListener('scroll', read, { passive: true });
    return () => window.removeEventListener('scroll', read);
  }, []);
  return away;
}

function decode(s: string | undefined): string {
  if (!s) return '';
  const first = s.split('/')[0] ?? '';
  try {
    return decodeURIComponent(first);
  } catch {
    return first;
  }
}

/**
 * Logs: the request log as a list of strips, newest first, with a live tail. The tail is
 * honest about itself: "Live" only while the event stream is open, "Paused" while rows wait
 * (by hand, or because you are reading), "Not live" when the connection is down.
 * The list never moves under a reader; new rows wait behind a button.
 */
export function LogsScreen() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const params = useParams();
  const id = decode(params['*']);
  const conn = useConnection().state;
  const stale = useIsStale();
  const lang = i18n.language;

  const [filters, setFilters] = useState<LogFilters>(noFilters);
  const query = useDeferredValue(filters.query);
  const effective = useMemo<LogFilters>(() => ({ ...filters, query }), [filters, query]);
  const [paused, setPaused] = useState(false);
  const scrolled = useScrolledAway();
  const [focusIn, setFocusIn] = useState(false);
  const hold = paused || scrolled || focusIn;

  const logs = useLogs(effective, hold);
  const { rows } = logs;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const health = useHealthDeep();

  const online = conn.kind === 'online' && conn.stream.state === 'open';
  const kind: LiveKind = !online
    ? conn.kind === 'online' && conn.stream.state === 'connecting'
      ? 'connecting'
      : 'stale'
    : paused
      ? 'paused'
      : hold
        ? 'reading'
        : 'live';

  // Say a change of state once, politely. Starting to read (a scroll) is not announced, and
  // no request ever is: the shell already summarises those once a second.
  const [spokenKind, setSpokenKind] = useState<LiveKind>(kind === 'reading' ? 'live' : kind);
  useEffect(() => {
    if (kind !== 'reading') setSpokenKind(kind);
  }, [kind]);
  const spoken = useDedupedLive(useThrottled(t(`logs.live.${spokenKind}`), ANNOUNCE_MS));

  const routes = useMemo(() => {
    const set = new Set<string>();
    for (const r of health.data?.routes ?? []) set.add(r.name);
    for (const r of logs.held) set.add(r.route);
    if (filters.route) set.add(filters.route);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [health.data, logs.held, filters.route]);

  // The row being read, and which row holds the list's one tab stop. Only a window of the
  // rows is in the DOM: the row with the tab stop (and so the focus) is always one of them,
  // wherever the page is scrolled to.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const rovingIndex = useMemo(() => {
    const at = focusedId === null ? -1 : rows.findIndex((r) => r.id === focusedId);
    return at >= 0 ? at : rows.length > 0 ? 0 : undefined;
  }, [rows, focusedId]);
  const roving = rovingIndex === undefined ? '' : (rows[rovingIndex]?.id ?? '');
  const win = useWindowedRows({
    count: rows.length,
    rowH: DEFAULT_ROW_H,
    focusIndex: rovingIndex,
  });
  const listRef = win.containerRef;
  const openedByUser = useRef(false);
  const lastOpened = useRef<string | null>(null);

  // A move by keyboard (or the return from a detail) names the row that should take focus;
  // it is rendered by the time this runs, because it is the roving row and so pinned.
  const wantFocus = useRef<string | null>(null);
  const [, nudge] = useReducer((n: number) => n + 1, 0);
  const focusRow = useCallback((rid: string) => {
    wantFocus.current = rid;
    setFocusedId(rid);
    nudge();
  }, []);
  useLayoutEffect(() => {
    const rid = wantFocus.current;
    if (rid === null) return;
    wantFocus.current = null;
    const buttons = listRef.current?.querySelectorAll<HTMLElement>('[data-log-id]') ?? [];
    for (const b of buttons) {
      if (b.dataset.logId === rid) {
        b.focus();
        break;
      }
    }
  });
  const indexOf = (target: EventTarget | null): number => {
    const li = (target as HTMLElement | null)?.closest?.<HTMLElement>('li[data-index]');
    const n = li ? Number(li.dataset.index) : -1;
    return Number.isInteger(n) ? n : -1;
  };

  const open = useCallback(
    (rid: string) => {
      openedByUser.current = true;
      lastOpened.current = rid;
      navigate(`/logs/${encodeURIComponent(rid)}`);
    },
    [navigate],
  );
  const close = useCallback(() => navigate('/logs'), [navigate]);

  // After the user opens a request, the detail's heading takes focus; after they close it,
  // the row they came from does. A deep link does neither (focus stays where the page put it).
  useEffect(() => {
    if (id && openedByUser.current) {
      detailHeading.current?.focus();
      openedByUser.current = false;
    }
    if (!id && lastOpened.current) {
      const back = lastOpened.current;
      lastOpened.current = null;
      if (rowsRef.current.some((r) => r.id === back)) focusRow(back);
    }
  }, [id, focusRow]);

  const onClick = (e: MouseEvent<HTMLOListElement>) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-log-id]');
    if (b?.dataset.logId) open(b.dataset.logId);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLOListElement>) => {
    const i = indexOf(e.target);
    if (i < 0) return;
    let to = i;
    if (e.key === 'ArrowDown') to = i + 1;
    else if (e.key === 'ArrowUp') to = i - 1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = rows.length - 1;
    else if (e.key === 'PageDown') to = i + 10;
    else if (e.key === 'PageUp') to = i - 10;
    else return;
    e.preventDefault();
    const target = rows[Math.min(Math.max(to, 0), rows.length - 1)];
    if (target) focusRow(target.id);
  };
  const onFocus = (e: FocusEvent<HTMLOListElement>) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-log-id]');
    if (b?.dataset.logId) setFocusedId(b.dataset.logId);
    setFocusIn(true); // the rows stop arriving above the one you are on
  };
  // The focused row can leave the page (a filter that matches nothing): no blur is sent for
  // it, so the tail would stay held with nothing focused.
  const listShown = rows.length > 0;
  useEffect(() => {
    if (!listShown) setFocusIn(false);
  }, [listShown]);
  const onBlur = (e: FocusEvent<HTMLOListElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setFocusIn(false);
  };

  const showNew = () => {
    window.scrollTo(0, 0);
    setPaused(false);
    setFocusIn(false);
    logs.release();
    headingRef.current?.focus();
  };

  const filtered = isFiltered(filters);
  const known = id ? rows.find((r) => r.id === id) : undefined;
  const q = logs.query;

  // The rows in the DOM, in list order: the window, and the pinned row before or after it.
  const shown = useMemo(() => {
    const out: number[] = [];
    if (win.pin !== null && win.pin < win.start) out.push(win.pin);
    for (let i = win.start; i < win.end; i++) out.push(i);
    if (win.pin !== null && win.pin >= win.end) out.push(win.pin);
    return out;
  }, [win.pin, win.start, win.end]);

  const body = (() => {
    if ((q.isPending || q.isPlaceholderData) && rows.length === 0) {
      return <p className="logs-loading">{t('logs.loading')}</p>;
    }
    if (q.isError && !q.data && rows.length === 0) {
      return (
        <EmptyState
          title={t('logs.error.title')}
          body={t('logs.error.body')}
          action={
            <Button variant="secondary" onClick={() => void q.refetch()}>
              {t('logs.error.retry')}
            </Button>
          }
        />
      );
    }
    if (rows.length === 0) {
      return filtered ? (
        <EmptyState
          title={t('logs.nomatch.title')}
          body={t('logs.nomatch.body')}
          action={
            <Button variant="secondary" onClick={() => setFilters(noFilters)}>
              {t('logs.filter.clear')}
            </Button>
          }
        />
      ) : (
        <EmptyState
          title={t('logs.empty.title')}
          body={t('logs.empty.body')}
          action={
            <Button variant="primary" onClick={() => navigate('/test')}>
              {t('logs.empty.action')}
            </Button>
          }
        />
      );
    }
    return (
      <>
        <ol
          className="logs-list"
          ref={listRef}
          aria-label={t('logs.list.label')}
          style={{ '--n': rows.length } as CSSProperties}
          onClick={onClick}
          onKeyDown={onKeyDown}
          onFocus={onFocus}
          onBlur={onBlur}
        >
          {shown.map((i) => {
            const r = rows[i];
            return r ? (
              <LogRow
                key={r.id}
                r={r}
                lang={lang}
                selected={r.id === id}
                roving={r.id === roving}
                index={i}
                size={rows.length}
              />
            ) : null;
          })}
        </ol>
        <div className="logs-foot">
          {logs.canLoadMore && (
            <Button variant="secondary" busy={q.isFetching} onClick={logs.loadMore}>
              {t('logs.older.more')}
            </Button>
          )}
          {logs.capped ? (
            <p className="logs-note">{t('logs.older.capped', { max: LOG_MAX })}</p>
          ) : logs.atServerLimit ? (
            <p className="logs-note">{t('logs.older.limit', { max: LOG_SERVER_MAX })}</p>
          ) : null}
        </div>
      </>
    );
  })();

  return (
    <div className="logs-root">
      <div
        className="logs"
        data-stale={stale ? 'true' : undefined}
        data-detail={id ? 'true' : undefined}
      >
        <section className="logs-pane" aria-labelledby="logs-title">
          <header className="logs-head">
            <h2 id="logs-title" className="logs-title" tabIndex={-1} ref={headingRef}>
              {t('logs.title')}
            </h2>
            <div className="logs-live" data-kind={kind}>
              <p className="logs-live__state">
                <Lamp state={lampOf[kind]} label={t(`logs.live.${kind}`)} />
                <span className="logs-live__hint">{t(`logs.live.${kind}.hint`)}</span>
              </p>
              <div className="logs-live__actions">
                {logs.pendingCount > 0 && (
                  <Button variant="primary" onClick={showNew}>
                    {t(logs.pendingMore ? 'logs.newMore' : 'logs.new', {
                      count: logs.pendingCount,
                    })}
                  </Button>
                )}
                <Button variant="secondary" onClick={() => setPaused((v) => !v)}>
                  {paused ? t('logs.action.resume') : t('logs.action.pause')}
                </Button>
              </div>
            </div>
          </header>
          {stale && (
            <Banner tone="warn" title={t('logs.stale.title')}>
              {t('logs.stale.body')}
            </Banner>
          )}
          <div className="logs-filters" role="search" aria-label={t('logs.filter.label')}>
            <Field label={t('logs.filter.route')}>
              {(fid, aria) => (
                <select
                  {...aria}
                  id={fid}
                  className={`${controlClass} fr-mono`}
                  value={filters.route}
                  onChange={(e) => setFilters((f) => ({ ...f, route: e.target.value }))}
                >
                  <option value="">{t('logs.filter.allRoutes')}</option>
                  {routes.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label={t('logs.filter.search')} hint={t('logs.filter.searchHint')}>
              {(fid, aria) => (
                <input
                  {...aria}
                  id={fid}
                  type="search"
                  className={controlClass}
                  autoComplete="off"
                  spellCheck={false}
                  value={filters.query}
                  onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
                />
              )}
            </Field>
            <label className="logs-check">
              <input
                type="checkbox"
                checked={filters.errors}
                onChange={(e) => setFilters((f) => ({ ...f, errors: e.target.checked }))}
              />
              <span>{t('logs.filter.errors')}</span>
            </label>
          </div>
          {rows.length > 0 && (
            <p className="logs-count">{t('logs.count', { count: rows.length })}</p>
          )}
          {body}
        </section>
        {id && (
          <aside
            className="logs-side"
            onKeyDown={(e) => {
              if (e.key === 'Escape') close();
            }}
          >
            <LogDetail id={id} known={known} onClose={close} headingRef={detailHeading} />
          </aside>
        )}
        <div className="fr-sr" role="status" aria-live="polite" aria-atomic="true" data-live-region>
          {spoken}
        </div>
      </div>
    </div>
  );
}
