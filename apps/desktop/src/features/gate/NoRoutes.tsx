// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { GateFrame } from './GateFrame';

/**
 * Relay is connected but has no route to send a message through. Setting one up is outside this app
 * (Relay Desktop or frapto-relay do it), so the page only says where, in words: no link, no button that
 * opens anything. The one key asks again, after the person has added a route.
 */
export function NoRoutes(p: { onRecheck: () => void }) {
  const { t } = useTranslation();
  return (
    <GateFrame
      cord="complete"
      word={t('gate.cord.noRoutes')}
      title={t('gate.noRoutes.title')}
      actions={
        <Button variant="primary" onClick={p.onRecheck}>
          {t('gate.retry')}
        </Button>
      }
    >
      <p>{t('gate.noRoutes.body')}</p>
    </GateFrame>
  );
}
