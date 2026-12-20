// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Lamp, type LampState } from '@frapto/ui';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation } from 'react-router-dom';
import { useConnection, useIsStale } from '../connection/useConnectionState';
import { screenFor } from '../router/meta';
import { useHealthDeep, useRecentLogs } from '../queries/useAdmin';
import { AssistantSlot } from './AssistantSlot';
import { sectionLamps } from './lamps';
import { Rack } from './Rack';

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
  const stale = useIsStale();
  const { pathname } = useLocation();
  const screen = screenFor(pathname);
  const [rackOpen, setRackOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);

  const health = useHealthDeep();
  const logs = useRecentLogs();
  const lamps = sectionLamps({ health: health.data, logs: logs.data?.requests });
  const cl = connectionLamp(conn.state);

  return (
    <div
      className="app"
      data-rack-expanded={rackOpen ? 'true' : 'false'}
      data-assistant={assistantOpen ? 'open' : 'closed'}
    >
      <button type="button" className="app-skip" onClick={() => mainRef.current?.focus()}>
        {t('shell.skip')}
      </button>
      <Rack
        expanded={rackOpen}
        onToggle={() => setRackOpen((v) => !v)}
        current={screen.rack}
        lamps={lamps}
      />
      <div className="app-center">
        <header className="app-top">
          <h1 className="app-top__title">{t(screen.titleKey)}</h1>
          <div className="app-top__tools">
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
            <Banner tone="info" title={t('shell.reconnecting.title')}>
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
          className="app-assistant"
          aria-label={t('shell.assistant.title')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setAssistantOpen(false);
          }}
        >
          <div className="app-assistant__head">
            <h2 className="app-assistant__title">{t('shell.assistant.title')}</h2>
            {/* At 900px and below the panel covers the toolbar button, so it carries its own. */}
            <Button variant="quiet" onClick={() => setAssistantOpen(false)}>
              {t('shell.assistant.hide')}
            </Button>
          </div>
          <p className="app-assistant__note">{t('shell.assistant.note')}</p>
          <AssistantSlot />
        </aside>
      )}
    </div>
  );
}
