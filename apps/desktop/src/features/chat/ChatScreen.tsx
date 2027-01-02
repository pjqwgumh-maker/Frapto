// SPDX-License-Identifier: Apache-2.0
import { Banner, Button } from '@frapto/ui';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { connectionInfo, isStaleState } from '../../app/connection/state';
import { useConnection } from '../../app/connection/useConnectionState';
import { PrefControls } from '../../app/shell/Theme';
import type { RunTurnDeps } from '../../chat/runTurn';
import { storeErrorKey } from '../../i18n/keys';
import type { ConversationStore } from '../../store/types';
import { Composer } from '../composer/Composer';
import type { RoutesState } from '../composer/useRoutes';
import { ConversationIndex } from '../index/ConversationIndex';
import { Ledger } from '../ledger/Ledger';
import type { ChatNav } from './useChatNav';
import { useChatSession } from './useChatSession';

/**
 * The chat screen: the index of conversations on the left (folded in a narrow window), and on the right the
 * open conversation as a ledger with the composer under it.
 *
 * Which conversation is open is an id (`nav`, kept above the gate so it survives the gate taking this screen
 * away). When none is selected the screen holds a fresh id of its own (a draft): nothing is stored until the
 * first line is sent, and then the conversation is created under that very id, so the turn that starts is
 * not interrupted by the selection that follows. Each conversation keeps its own unsent text.
 *
 * While the connection is lost the composer is paused (what was written stays) and nothing is sent; when it
 * returns nothing is sent by itself either. `createDeps` is asked only at the moment of a send, and never
 * while the connection is stale.
 */
export function ChatScreen(p: {
  store: ConversationStore;
  /** The request's dependencies (address, token, fetch), or null when there is no connection to use. */
  createDeps: () => RunTurnDeps | null;
  routes: RoutesState;
  nav: ChatNav;
  now?: () => number;
  newId?: () => string;
  timeZone?: string;
}) {
  const { t } = useTranslation();
  const conn = useConnection();
  const stale = isStaleState(conn.state);
  const now = useMemo(() => p.now ?? Date.now, [p.now]);
  const newId = useMemo(() => p.newId ?? (() => crypto.randomUUID()), [p.newId]);

  const { nav } = p;
  const { selectedId, currentId } = nav;

  const session = useChatSession(p.store, () => (stale ? null : p.createDeps()), currentId, {
    now,
    newId,
    onCreated: nav.created,
  });

  const title = session.conversation?.title ?? '';
  // The refusal is about the access the page held when it was made. Once the connection layer has read the
  // details again (a new `info` object: Reconnect, or a relay that came back), the banner has done its job
  // and goes; the failed answer stays as it is, and nothing is sent by reconnecting.
  const info = connectionInfo(conn.state);
  const refused = session.live.status === 'failed' && session.live.errorCode === 'auth';
  const [refusedWith, setRefusedWith] = useState<{ live: unknown; info: unknown } | null>(null);
  if (refused && refusedWith?.live !== session.live) setRefusedWith({ live: session.live, info });
  else if (!refused && refusedWith !== null) setRefusedWith(null);
  const authFailed =
    refused &&
    (refusedWith === null || refusedWith.live !== session.live || refusedWith.info === info);

  return (
    <div className="fd-chat">
      <aside className="fd-chat__index">
        <ConversationIndex
          store={p.store}
          now={now}
          selectedId={selectedId}
          onSelect={nav.select}
          busyId={session.busy ? currentId : null}
          refreshToken={session.version}
          {...(p.timeZone ? { timeZone: p.timeZone } : {})}
          newId={newId}
        />
      </aside>
      <main className="fd-chat__main" id="main">
        <header className="fd-chat__head">
          <h1 className="fd-chat__title" dir="auto">
            {title === '' ? t('chat.newTitle') : title}
          </h1>
          <PrefControls expanded={false} />
        </header>

        <div className="fd-chat__notices">
          {stale && (
            <Banner
              tone="warn"
              silent
              title={t('chat.lost.title')}
              actions={
                <Button variant="secondary" onClick={conn.retry}>
                  {t('chat.lost.retry')}
                </Button>
              }
            >
              {t('chat.lost.body')}
            </Banner>
          )}
          {authFailed && (
            <Banner
              tone="warn"
              silent
              title={t('chat.auth.title')}
              actions={
                <Button variant="secondary" onClick={conn.retry}>
                  {t('chat.auth.retry')}
                </Button>
              }
            >
              {t('chat.auth.body')}
            </Banner>
          )}
          {session.status === 'failed' && (
            <Banner
              tone="error"
              title={t('chat.load.failed')}
              actions={
                <Button variant="secondary" onClick={session.reload}>
                  {t('chat.load.retry')}
                </Button>
              }
            />
          )}
          {session.status !== 'failed' && session.error !== null && (
            <Banner
              tone="error"
              title={t(storeErrorKey(session.error.code))}
              actions={
                <Button variant="secondary" onClick={session.clearError}>
                  {t('chat.dismiss')}
                </Button>
              }
            />
          )}
        </div>

        <div className="fd-chat__ledger">
          <Ledger
            entries={session.entries}
            live={session.live}
            now={now}
            {...(p.timeZone ? { timeZone: p.timeZone } : {})}
          />
        </div>

        <div className="fd-chat__composer">
          <Composer
            key={currentId}
            initialDraft={nav.drafts.get(currentId)}
            onDraftChange={(text) => nav.drafts.set(currentId, text)}
            busy={session.busy}
            disabled={stale || session.status !== 'ready'}
            onSend={session.send}
            onStop={session.stop}
            route={session.route}
            routes={p.routes.routes}
            routesStatus={p.routes.status}
            onRoute={(r) => void session.setRoute(r)}
          />
        </div>
      </main>
    </div>
  );
}
