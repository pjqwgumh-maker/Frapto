// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from 'react-i18next';
import { PrefControls } from './app/shell/Theme';

/** The screens arrive in Tasks 12 to 16; until then this holds the name and the two preference keys. */
export function App() {
  const { t } = useTranslation();
  return (
    <main>
      <h1>{t('app.name')}</h1>
      <PrefControls expanded />
    </main>
  );
}
