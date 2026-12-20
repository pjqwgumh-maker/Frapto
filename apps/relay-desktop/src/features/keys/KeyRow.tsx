// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Button, Lamp, Mono, Strip } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { keyLamp } from './keyState';
import { ProbeLine, type ProbeState } from './ProbeLine';

export type RowBusy = 'test' | 'toggle' | 'delete' | undefined;

export interface KeyRowProps {
  k: Schemas['Key'];
  probe?: ProbeState | undefined;
  busy?: RowBusy;
  /** The connection is lost: nothing may change. */
  frozen: boolean;
  /** The server's type and message for the last action that failed on this key. */
  error?: { type: string; message: string } | undefined;
  onTest(): void;
  onToggle(): void;
  onDelete(): void;
}

/**
 * One key as a strip. The value is write-only: all this row can show is what the
 * server chose to return (`masked`), copied as sent and never reshaped here.
 */
export function KeyRow(p: KeyRowProps) {
  const { t } = useTranslation();
  const { k } = p;
  const state = keyLamp(k);
  const label = !k.available && !k.disabled ? t('keys.state.missing') : t(`shell.lamp.${state}`);
  const where =
    k.scheme === 'keychain' && k.backend === 'file'
      ? t('keys.scheme.keychainFile')
      : t(`keys.scheme.${k.scheme}`);
  const mine = k.scheme === 'keychain';
  const lock = p.frozen || p.busy !== undefined;
  return (
    <Strip as="li" className="keys-row" aria-label={k.name} data-state={state}>
      <div className="keys-row__lamp">
        <Lamp state={state} label={label} />
      </div>
      <div className="keys-row__id">
        <Mono className="keys-row__name">{k.name}</Mono>
        <span className="keys-row__where" data-file={k.backend === 'file' ? 'true' : undefined}>
          {where}
        </span>
      </div>
      <div className="keys-row__value">
        {k.masked ? (
          <Mono className="keys-socket">{k.masked}</Mono>
        ) : (
          <span className="keys-socket keys-socket--empty">{t('keys.row.unresolved')}</span>
        )}
      </div>
      <div className="keys-row__detail">
        <p className="keys-row__use">
          {k.orphan || k.providers.length === 0 ? (
            t('keys.row.orphan')
          ) : (
            <>
              <span>{t('keys.row.usedBy')}</span>
              {k.providers.map((u) => (
                <Mono key={u.provider} className="keys-row__provider">
                  {u.provider}
                </Mono>
              ))}
            </>
          )}
        </p>
        {!mine && <p className="keys-row__external">{t('keys.row.external')}</p>}
      </div>
      <div className="keys-row__actions">
        <Button
          variant="secondary"
          aria-label={t('keys.row.testAria', { name: k.name })}
          busy={p.busy === 'test'}
          disabled={lock && p.busy !== 'test'}
          onClick={p.onTest}
        >
          {t('keys.row.test')}
        </Button>
        <Button
          variant="quiet"
          aria-label={t(k.disabled ? 'keys.row.enableAria' : 'keys.row.disableAria', {
            name: k.name,
          })}
          busy={p.busy === 'toggle'}
          disabled={lock && p.busy !== 'toggle'}
          onClick={p.onToggle}
        >
          {t(k.disabled ? 'keys.row.enable' : 'keys.row.disable')}
        </Button>
        {mine ? (
          <Button
            variant="quiet"
            aria-label={t('keys.row.deleteAria', { name: k.name })}
            busy={p.busy === 'delete'}
            disabled={lock && p.busy !== 'delete'}
            onClick={p.onDelete}
          >
            {t('keys.row.delete')}
          </Button>
        ) : (
          // Keeps the other two buttons where they are on every row.
          <Button
            variant="quiet"
            className="keys-row__spacer"
            aria-hidden="true"
            tabIndex={-1}
            disabled
          >
            {t('keys.row.delete')}
          </Button>
        )}
      </div>
      {(p.probe || p.error) && (
        <div className="keys-row__result">
          {p.probe && <ProbeLine probe={p.probe} />}
          {p.error && (
            <p className="keys-row__error" role="alert">
              <strong>{t('keys.row.failed')}</strong> <Mono>{p.error.type}</Mono>{' '}
              {p.error.message || t('keys.row.noAnswer')}
            </p>
          )}
        </div>
      )}
    </Strip>
  );
}
