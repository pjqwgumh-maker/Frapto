// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Lamp, type LampState } from '@frapto/ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation } from 'react-router-dom';
import { useConnection, useIsStale } from '../connection/useConnectionState';
import { useAnnounce } from '../live/announcer';
import { screenFor } from '../router/meta';
import { useHealthDeep, useRecentLogs } from '../queries/useAdmin';
import { useAssistantSession } from '../../features/assistant/useAssistantSession';
import { HandoverDialog } from '../../features/config/HandoverDialog';
import { useHandover } from '../../features/config/useHandover';
import { AssistantSlot } from './AssistantSlot';
import { AssistantEntryContext, type AssistantRequest } from './assistantEntry';
import { providersPaused, sectionLamps } from './lamps';
import { Rack } from './Rack';

const OVERLAY_QUERY = '(max-width: 900px)';
const FOCUSABLE =
  'a[href],button:not([disabled]),input,select,textarea,[tabindex]:not([tabindex="-1"])';

/** At 900px and below the assistant panel covers the screen, so it behaves as a dialog. */
const isOverlay = () =>
  typeof window.matchMedia === 'function' && window.matchMedia(OVERLAY_QUERY).matches;

function connectionLamp(s: ReturnType<typeof useConnection>['state']): {
  state: LampState;
  key: string;
} {
  if (s.kind === 'lost') return { state: 'down', key: 'lost' };
  if (s.kind === 'online') {
    if (s.stream.state === 'open') return { state: 'ok', key: 'online' };
    if (s.stream.state === 'reconnecting') return { state: 'cooling', key: 'reconnecting' };
  }
  return { state: 'unknown', key: 'connecting' };
}

/**
 * The frame: rack on the left, the screen in the middle, an assistant slot on
 * the right (closed by default). While the relay is unreachable the last
 * values stay on screen, marked stale, and nothing can be changed.
 */
export function Shell() {
  const { t } = useTranslation();
  const conn = useConnection();
  const connStale = useIsStale();
  const { pathname } = useLocation();
  const screen = screenFor(pathname);
  const [rackOpen, setRackOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  // Held here, not in the panel, so that closing the panel does not lose the conversation.
  const session = useAssistantSession(assistantOpen);
  // A screen's "ask about this" waits here until the panel has taken it (see AssistantPanel).
  const [seed, setSeed] = useState<(AssistantRequest & { nonce: number }) | null>(null);
  const nonce = useRef(0);
  const openAssistant = useCallback((r: AssistantRequest) => {
    setAssistantOpen(true);
    setSeed({ ...r, nonce: ++nonce.current });
  }, []);
  const dropSeed = useCallback(() => setSeed(null), []);
  // A proposal becomes a draft in the config editor; a narrow window then shows the editor, not the panel.
  const handover = useHandover({
    onPlaced: () => {
      if (isOverlay()) setAssistantOpen(false);
    },
  });

  // At 900px and below the open panel covers the screen: everything behind it is inert, so
  // neither Tab nor a screen reader's cursor can leave it. Whatever was inert stays inert.
  useEffect(() => {
    const app = appRef.current;
    if (!assistantOpen || !app) return undefined;
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia(OVERLAY_QUERY) : null;
    let undo: Array<() => void> = [];
    const apply = () => {
      for (const f of undo) f();
      undo = [];
      if (!isOverlay()) return;
      for (const el of Array.from(app.children)) {
        if (el === panelRef.current || el.hasAttribute('inert')) continue;
        el.setAttribute('inert', '');
        undo.push(() => el.removeAttribute('inert'));
      }
    };
    apply();
    mq?.addEventListener('change', apply);
    return () => {
      mq?.removeEventListener('change', apply);
      for (const f of undo) f();
    };
  }, [assistantOpen]);

  // Focus moves into the panel on open and back to its toggle on close; Escape
  // closes it from anywhere, not only from inside.
  useEffect(() => {
    if (assistantOpen) {
      wasOpen.current = true;
      // The panel puts focus where it belongs (the question box); only when it did not, the panel itself.
      if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus();
      const onKey = (e: KeyboardEvent) => {
        // A part of the panel that used Escape for itself (closing the review) says so.
        if (e.key === 'Escape' && !e.defaultPrevented) setAssistantOpen(false);
      };
      document.addEventListener('keydown', onKey);
      return () => document.removeEventListener('keydown', onKey);
    }
    if (wasOpen.current) {
      wasOpen.current = false;
      toolsRef.current?.querySelector<HTMLElement>('button[aria-expanded]')?.focus();
    }
    return undefined;
  }, [assistantOpen]);

  const trapTab = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab' || !isOverlay()) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0] ?? e.currentTarget;
    const last = items[items.length - 1] ?? e.currentTarget;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === e.currentTarget)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const health = useHealthDeep();
  const logs = useRecentLogs();
  // REST can fail while the stream is still open (a relay that hangs on HTTP but
  // answers on WebSocket). TanStack keeps the old data; it must not look fresh.
  const stale = connStale || health.isRefetchError || logs.isRefetchError;
  const lamps = sectionLamps({ health: health.data, logs: logs.data?.requests });
  const cl = connectionLamp(conn.state);
  // The connection is the shell's to announce: the banners below are silent and the screens do not repeat it.
  useAnnounce(
    'state',
    conn.state.kind === 'lost'
      ? t('shell.stale.title')
      : conn.state.kind === 'online' && conn.state.stream.state === 'reconnecting'
        ? t('shell.reconnecting.title')
        : '',
  );

  return (
    <AssistantEntryContext.Provider value={openAssistant}>
      <div
        ref={appRef}
        className="app"
        data-rack-expanded={rackOpen ? 'true' : 'false'}
        data-assistant={assistantOpen ? 'open' : 'closed'}
        data-stale={stale ? 'true' : undefined}
      >
        <button type="button" className="app-skip" onClick={() => mainRef.current?.focus()}>
          {t('shell.skip')}
        </button>
        <Rack
          expanded={rackOpen}
          onToggle={() => setRackOpen((v) => !v)}
          current={screen.rack}
          lamps={lamps}
          paused={health.data ? providersPaused(health.data) : false}
        />
        <div className="app-center">
          <header className="app-top">
            <h1 className="app-top__title">{t(screen.titleKey)}</h1>
            <div className="app-top__tools" ref={toolsRef}>
              <Lamp state={cl.state} label={t(`shell.conn.${cl.key}`)} />
              <Button
                variant="secondary"
                aria-expanded={assistantOpen}
                aria-label={assistantOpen ? t('shell.assistant.close') : t('shell.assistant.open')}
                onClick={() => setAssistantOpen((v) => !v)}
              >
                {t('shell.assistant.title')}
              </Button>
            </div>
          </header>
          {conn.state.kind === 'lost' && (
            <div className="app-notice">
              <Banner
                tone="warn"
                silent
                title={t('shell.stale.title')}
                actions={
                  <Button variant="secondary" onClick={conn.retry}>
                    {t('shell.stale.retry')}
                  </Button>
                }
              >
                {t('shell.stale.body')}
              </Banner>
            </div>
          )}
          {conn.state.kind === 'online' && conn.state.stream.state === 'reconnecting' && (
            <div className="app-notice">
              <Banner tone="info" silent title={t('shell.reconnecting.title')}>
                {t('shell.reconnecting.body')}
              </Banner>
            </div>
          )}
          <main
            id="main"
            ref={mainRef}
            tabIndex={-1}
            className="app-main"
            data-stale={stale ? 'true' : undefined}
          >
            <Outlet />
          </main>
        </div>
        {assistantOpen && (
          <aside
            ref={panelRef}
            tabIndex={-1}
            className="app-assistant"
            aria-label={t('shell.assistant.title')}
            onKeyDown={trapTab}
          >
            <div className="app-assistant__head">
              <h2 className="app-assistant__title">{t('shell.assistant.title')}</h2>
              {/* At 900px and below the panel covers the toolbar button, so it carries its own. */}
              <Button variant="quiet" onClick={() => setAssistantOpen(false)}>
                {t('shell.assistant.hide')}
              </Button>
            </div>
            <AssistantSlot
              assistant={session.assistant}
              routes={session.routes}
              connected={session.connected}
              onRetryConnection={conn.retry}
              seed={seed}
              onSeedTaken={dropSeed}
              onReviewProposal={handover.start}
              onLeave={() => {
                if (isOverlay()) setAssistantOpen(false);
              }}
            />
          </aside>
        )}
        <HandoverDialog handover={handover} />
      </div>
    </AssistantEntryContext.Provider>
  );
}
