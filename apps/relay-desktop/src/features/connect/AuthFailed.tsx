// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { ConnectScreen } from './ConnectScreen';
import { GateFrame } from './GateFrame';

/** Full screen: Relay answered, but refused the token (rotated, or a wrong one typed). */
export function AuthFailed() {
  const { t } = useTranslation();
  const { kind, retry } = useConnection();
  return (
    <GateFrame cord="refused">
      <h1 className="app-gate__title">{t('connect.auth.title')}</h1>
      <p className="app-gate__body">
        {kind === 'tauri' ? t('connect.auth.bodyDesktop') : t('connect.auth.bodyWeb')}
      </p>
      {kind === 'tauri' ? (
        <div>
          <Button variant="primary" onClick={retry}>
            {t('connect.auth.reload')}
          </Button>
        </div>
      ) : (
        <ConnectScreen />
      )}
    </GateFrame>
  );
}
