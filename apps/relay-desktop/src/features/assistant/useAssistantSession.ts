// SPDX-License-Identifier: Apache-2.0
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection, useIsStale } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import type { RoutesState } from './panelTypes';
import { createAssistantPort } from './port';
import { useAssistant, type AssistantState } from './useAssistant';

const NO_EPOCH = {};

/**
 * The assistant for the shell: the port (reads and chat only), the conversation, and the route
 * names. It lives as long as the shell, so closing the panel does not lose the conversation;
 * another relay or a rotated token drops it (the connection layer changes the epoch).
 */
export function useAssistantSession(open: boolean): {
  assistant: AssistantState;
  routes: RoutesState;
  connected: boolean;
} {
  const conn = useConnection();
  const stale = useIsStale();
  const { i18n } = useTranslation();
  const { client, assistant: session } = conn;
  const port = useMemo(
    () => (client && session ? createAssistantPort(client, session.chatClient) : null),
    [client, session],
  );
  const assistant = useAssistant({
    port,
    redactor: () => (session ? session.redactor() : Promise.reject(new Error('no connection'))),
    epoch: session?.epoch ?? NO_EPOCH,
    lang: i18n.language.startsWith('ja') ? 'ja' : 'en',
  });
  const list = useQuery({
    queryKey: qk.routes,
    queryFn: ({ signal }) =>
      port ? port.listRoutes({ signal }) : Promise.reject(new Error('offline')),
    enabled: open && port !== null,
  });
  const names = useMemo(
    () =>
      (list.data?.routes ?? []).filter((r) => (r.category ?? 'chat') === 'chat').map((r) => r.name),
    [list.data],
  );
  const routes: RoutesState = {
    status:
      port === null
        ? 'ready'
        : list.isError && !list.data
          ? 'error'
          : list.data
            ? 'ready'
            : 'loading',
    names,
    retry: () => void list.refetch(),
  };
  return { assistant, routes, connected: port !== null && !stale };
}
