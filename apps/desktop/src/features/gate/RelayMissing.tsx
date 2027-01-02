// SPDX-License-Identifier: Apache-2.0
import { Button, Mono } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import type { MissingReason } from '../../app/connection/state';
import { useConnection } from '../../app/connection/useConnectionState';
import { Connect } from './Connect';
import { GateFrame } from './GateFrame';

// A shell command, not prose: it is the same in every language.
const RELAY_COMMAND = 'frapto-relay serve';

/** The closed list of reasons (state.ts). Anything else is the plain "not found"; its text is never used. */
const REASON_KEY: Record<
  MissingReason,
  'gate.missing.startFailed' | 'gate.missing.timeout' | null
> = { origin: null, start_failed: 'gate.missing.startFailed', timeout: 'gate.missing.timeout' };

/**
 * No relay answered. Nothing here starts anything by itself: the bundled relay is started only when the
 * person presses the start key (D6), and the same key only exists where the app can start one.
 */
export function RelayMissing() {
  const { t } = useTranslation();
  const { kind, canStart, starting, start, retry, state } = useConnection();
  const reason =
    state.kind === 'relay_missing' && state.reason && Object.hasOwn(REASON_KEY, state.reason)
      ? state.reason
      : undefined;

  if (reason === 'origin') {
    return (
      <GateFrame
        cord="failed"
        word={t('gate.cord.refused')}
        title={t('gate.origin.title')}
        actions={
          <Button variant="secondary" onClick={retry}>
            {t('gate.retry')}
          </Button>
        }
      >
        <p>
          {t('gate.origin.body')} <Mono>{window.location.origin}</Mono>
        </p>
        <p>{t('gate.origin.fix')}</p>
      </GateFrame>
    );
  }

  if (starting) {
    return (
      <GateFrame
        cord="waiting"
        word={t('gate.cord.starting')}
        title={t('gate.starting.title')}
        actions={
          <>
            <Button variant="primary" busy>
              {t('gate.starting')}
            </Button>
            <Button variant="secondary" disabled>
              {t('gate.retry')}
            </Button>
          </>
        }
      >
        <p>{t('gate.starting.body')}</p>
      </GateFrame>
    );
  }

  const failure = reason ? REASON_KEY[reason] : null;
  const form = kind === 'manual' && import.meta.env.VITE_WEB_MODE === '1';
  return (
    <GateFrame
      cord="failed"
      word={t('gate.cord.missing')}
      title={t('gate.missing.title')}
      actions={
        <>
          {canStart && (
            <Button variant="primary" onClick={start}>
              {t('gate.start')}
            </Button>
          )}
          <Button variant={canStart || form ? 'secondary' : 'primary'} onClick={retry}>
            {t('gate.retry')}
          </Button>
        </>
      }
    >
      <p>{failure ? t(failure) : t(canStart ? 'gate.missing.body' : 'gate.missing.bodyPlain')}</p>
      {(failure || !canStart) && (
        <p>
          {t('gate.missing.command')} <Mono className="fd-gate__command">{RELAY_COMMAND}</Mono>
        </p>
      )}
      {form && <Connect />}
    </GateFrame>
  );
}
