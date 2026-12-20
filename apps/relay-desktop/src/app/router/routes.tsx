// SPDX-License-Identifier: Apache-2.0
import { EmptyState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from '../shell/Shell';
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
            <Route key={s.path} index element={<Pending />} />
          ) : (
            <Route key={s.path} path={s.path.slice(1)} element={<Pending />} />
          ),
        )}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
