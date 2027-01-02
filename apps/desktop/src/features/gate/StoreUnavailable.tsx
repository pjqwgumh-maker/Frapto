// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { GateFrame } from './GateFrame';

/**
 * The conversation store could not be opened. The app stays up and usable (language, theme, try again); the
 * sentence is fixed, so no path or database message can reach the screen.
 */
export function StoreUnavailable(p: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <GateFrame
      cord="failed"
      word={t('gate.cord.store')}
      title={t('gate.store.title')}
      actions={
        <Button variant="primary" onClick={p.onRetry}>
          {t('gate.store.retry')}
        </Button>
      }
    >
      <p>{t('gate.store.body')}</p>
    </GateFrame>
  );
}
