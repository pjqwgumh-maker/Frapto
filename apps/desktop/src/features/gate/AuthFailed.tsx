// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { Connect } from './Connect';
import { GateFrame } from './GateFrame';

/**
 * Relay answered, and refused the token (restarted with a new one, or a wrong one typed). The sentence is
 * fixed: the response, the status text and the token are never shown. Inside the app the way out is to read
 * the connection details again; in web mode it is to type the current token.
 */
export function AuthFailed() {
  const { t } = useTranslation();
  const { kind, retry } = useConnection();
  const form = kind === 'manual' && import.meta.env.VITE_WEB_MODE === '1';
  return (
    <GateFrame
      cord="complete"
      word={t('gate.cord.refused')}
      title={t('gate.auth.title')}
      actions={
        form ? undefined : (
          <Button variant="primary" onClick={retry}>
            {t('gate.retry')}
          </Button>
        )
      }
    >
      <p>{t(form ? 'gate.auth.bodyManual' : 'gate.auth.bodyDesktop')}</p>
      {form && <Connect />}
    </GateFrame>
  );
}
