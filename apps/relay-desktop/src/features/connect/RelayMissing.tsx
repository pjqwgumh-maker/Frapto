// SPDX-License-Identifier: Apache-2.0
import { Button, Mono } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { ConnectScreen } from './ConnectScreen';
import { GateFrame } from './GateFrame';

// A shell command, not prose: it is the same in every language.
const RELAY_COMMAND = 'frapto-relay serve';

/** Full screen: no relay could be reached. Desktop starts it; the web build asks for the address. */
export function RelayMissing() {
  const { t } = useTranslation();
  const { kind, retry, state } = useConnection();
  if (state.kind === 'relay_missing' && state.reason === 'origin' && kind !== 'tauri') {
    return (
      <GateFrame cord="open">
        <h1 className="app-gate__title">{t('connect.origin.title')}</h1>
        <p className="app-gate__body">
          {t('connect.origin.body')} <Mono>{location.origin}</Mono>
        </p>
        <p className="app-gate__body">{t('connect.origin.fix')}</p>
        <ConnectScreen />
      </GateFrame>
    );
  }
  return (
    <GateFrame cord="open">
      <h1 className="app-gate__title">{t('connect.missing.title')}</h1>
      {kind === 'tauri' ? (
        <>
          <p className="app-gate__body">{t('connect.missing.bodyDesktop')}</p>
          <div>
            <Button variant="primary" onClick={retry}>
              {t('connect.missing.start')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="app-gate__body">{t('connect.missing.bodyWeb')}</p>
          <p className="app-gate__body">
            {t('connect.missing.command')} <Mono>{RELAY_COMMAND}</Mono>
          </p>
          <ConnectScreen />
        </>
      )}
    </GateFrame>
  );
}
