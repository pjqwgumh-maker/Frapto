// SPDX-License-Identifier: Apache-2.0
import { EmptyState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from '../shell/Shell';
import { DashboardScreen } from '../../features/dashboard/DashboardScreen';
import { ProvidersScreen } from '../../features/providers/ProvidersScreen';
import { RoutesScreen } from '../../features/routes/RoutesScreen';
import { ConfigScreen } from '../../features/config/ConfigScreen';
import { LogsScreen } from '../../features/logs/LogsScreen';
import { TestChatScreen } from '../../features/test/TestChatScreen';
import { KeysScreen } from '../../features/keys/KeysScreen';
import { screens } from './meta';

/** Until a screen is built (Tasks 6 to 13) its path shows this. */
function Pending() {
  const { t } = useTranslation();
  return <EmptyState title={t('shell.pending.title')} body={t('shell.pending.body')} />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<Shell />}>
        {screens.map((s) =>
          s.path === '/' ? (
            <Route key={s.path} index element={<DashboardScreen />} />
          ) : s.path === '/providers' ? (
            <Route key={s.path} path="providers" element={<ProvidersScreen />} />
          ) : s.path === '/keys' ? (
            <Route key={s.path} path="keys" element={<KeysScreen />} />
          ) : s.path === '/routes' ? (
            <Route key={s.path} path="routes" element={<RoutesScreen />} />
          ) : s.path === '/settings' ? (
            <Route key={s.path} path="settings" element={<ConfigScreen />} />
          ) : s.path === '/logs' ? (
            // One element for the list and for #/logs/<id>, so the list keeps its state
            // (filters, held rows, scroll) while a request is open.
            <Route key={s.path} path="logs/*" element={<LogsScreen />} />
          ) : s.path === '/test' ? (
            <Route key={s.path} path="test" element={<TestChatScreen />} />
          ) : (
            <Route key={s.path} path={s.path.slice(1)} element={<Pending />} />
          ),
        )}
        <Route path="routes/:name" element={<RoutesScreen />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
