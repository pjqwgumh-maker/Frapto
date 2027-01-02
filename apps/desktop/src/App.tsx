// SPDX-License-Identifier: Apache-2.0
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { connectionInfo } from './app/connection/state';
import { useConnection } from './app/connection/useConnectionState';
import { createRunTurnDeps } from './chat/runTurn';
import { ChatScreen } from './features/chat/ChatScreen';
import { useChatNav } from './features/chat/useChatNav';
import { useStoreStartup, type StoreEnv } from './features/chat/startup';
import { defaultStoreEnv } from './features/chat/storeEnv';
import { useRoutes } from './features/composer/useRoutes';
import { Gate, type ExtraGate } from './features/gate/Gate';
import { GateFrame } from './features/gate/GateFrame';

/**
 * The app behind the connection layer: the conversation store is opened (and the entries an earlier run left
 * `pending` are recovered) before anything is listed, the routes are read, and the gate in front of the chat
 * is chosen: the store that could not open first, then a relay with no route. The chat itself is the
 * ChatScreen; the relay gates (no relay, token refused) are the Gate's own.
 */
export function App(p: { env?: StoreEnv }) {
  const { t } = useTranslation();
  const conn = useConnection();
  const fallback = useMemo(() => (p.env ? null : defaultStoreEnv()), [p.env]);
  const env = p.env ?? fallback;
  if (env === null) throw new Error('no store');

  // Above the gate: the open conversation and the unsent lines outlive the screen being taken away.
  const nav = useChatNav();
  const startup = useStoreStartup(env, Date.now);
  const routes = useRoutes(conn.client);
  const { reload: reloadRoutes } = routes;

  const info = connectionInfo(conn.state);
  const connected = info !== undefined;
  const gate: ExtraGate | undefined =
    startup.state === 'unavailable'
      ? 'store_unavailable'
      : connected && routes.status === 'ready' && routes.routes.length === 0
        ? 'no_routes'
        : undefined;

  const recheck = useCallback(() => {
    if (startup.state === 'unavailable') startup.recheck();
    else reloadRoutes();
  }, [startup, reloadRoutes]);

  // The request's dependencies are made when a line is sent, from the connection as it is then: the token
  // is read here and goes to the relay client, and nowhere else.
  const createDeps = useCallback(() => {
    const now = connectionInfo(conn.state);
    if (now === undefined) return null;
    return createRunTurnDeps({
      baseUrl: now.baseUrl,
      token: now.token,
      fetch: globalThis.fetch.bind(globalThis),
    });
  }, [conn.state]);

  return (
    <Gate {...(gate ? { gate } : {})} onRecheck={recheck}>
      {startup.state === 'ready' ? (
        <ChatScreen store={env.store} createDeps={createDeps} routes={routes} nav={nav} />
      ) : (
        <GateFrame cord="waiting" word={t('gate.cord.looking')} title={t('chat.opening')}>
          <p>{t('chat.opening.body')}</p>
        </GateFrame>
      )}
    </Gate>
  );
}
