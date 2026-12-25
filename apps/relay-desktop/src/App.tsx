// SPDX-License-Identifier: Apache-2.0
import { Lamp } from '@frapto/ui';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import { ConnectionProvider } from './app/connection/ConnectionProvider';
import { useConnection } from './app/connection/useConnectionState';
import { EventsProvider } from './app/events/EventsProvider';
import { SetupStoreProvider } from './features/onboarding/setupStore';
import { ConfigStoreProvider } from './features/config/configStore';
import { ProviderStoreProvider } from './features/providers/providerStore';
import { EditorStoreProvider } from './features/routes/editorStore';
import { QuitGuard } from './app/shell/QuitGuard';
import { createQueryClient } from './app/queries/queryClient';
import { AppErrorBoundary, RouteErrorScreen } from './app/CrashScreen';
import { AppRoutes } from './app/router/routes';
import { AuthFailed } from './features/connect/AuthFailed';
import { GateFrame } from './features/connect/GateFrame';
import { RelayMissing } from './features/connect/RelayMissing';

function Discovering() {
  const { t } = useTranslation();
  return (
    <GateFrame cord="open">
      <h1 className="app-gate__title">{t('connect.discovering.title')}</h1>
      <Lamp state="unknown" label={t('connect.discovering.state')} />
    </GateFrame>
  );
}

/** What to show for each connection state. Online and lost both keep the shell (and its stale data). */
function Gate() {
  const { state } = useConnection();
  switch (state.kind) {
    case 'discovering':
      return <Discovering />;
    case 'relay_missing':
      return <RelayMissing />;
    case 'auth_failed':
      return <AuthFailed />;
    case 'online':
    case 'lost':
      return <AppRoutes />;
  }
}

export function App({ queryClient }: { queryClient?: QueryClient }) {
  const qc = useMemo(() => queryClient ?? createQueryClient(), [queryClient]);
  // A data router: screens with unsaved edits can ask before the address changes (useBlocker).
  const router = useMemo(
    () => createHashRouter([{ path: '*', element: <Gate />, errorElement: <RouteErrorScreen /> }]),
    [],
  );
  return (
    <AppErrorBoundary>
      <QueryClientProvider client={qc}>
        <ConnectionProvider>
          <EventsProvider>
            <EditorStoreProvider>
              <ConfigStoreProvider>
                <ProviderStoreProvider>
                  <SetupStoreProvider>
                    <RouterProvider router={router} />
                    <QuitGuard />
                  </SetupStoreProvider>
                </ProviderStoreProvider>
              </ConfigStoreProvider>
            </EditorStoreProvider>
          </EventsProvider>
        </ConnectionProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  );
}
