// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Button, Lamp, Mono, Strip, type LampState } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import type { ProbeState } from '../keys/ProbeLine';
import { ProbeReport } from './ProbeReport';
import { isEditableType } from './providerTypes';

export type RowBusy = 'test' | 'delete' | undefined;

export interface ProviderRowProps {
  p: Schemas['ProviderView'];
  /** From deep health; absent while it has not been read. */
  status?: LampState | undefined;
  probe?: ProbeState | undefined;
  busy?: RowBusy;
  /** The connection is lost: nothing may change. */
  frozen: boolean;
  error?: { type: string; message: string } | undefined;
  onTest(): void;
  onEdit(): void;
  onDelete(): void;
}

export const refName = (ref: string): string => ref.slice(ref.indexOf(':') + 1);

/** One provider as a strip: state, identity and address, the keys it uses, then what you can do. */
export function ProviderRow(p: ProviderRowProps) {
  const { t } = useTranslation();
  const { p: v } = p;
  const state: LampState = p.status ?? 'unknown';
  const editable = isEditableType(v.type);
  const lock = p.frozen || p.busy !== undefined;
  const address = v.base_url ?? v.effective.base_url;
  const typeKey = `providers.type.${v.type.replace('-', '_')}`;
  const keys = v.keys ?? [];
  return (
    <Strip as="li" className="providers-row" aria-label={v.id} data-state={state}>
      <div className="providers-row__lamp">
        <Lamp state={state} label={t(`shell.lamp.${state}`)} />
      </div>
      <div className="providers-row__id">
        <Mono className="providers-row__name">{v.id}</Mono>
        <span className="providers-row__type">{t(typeKey)}</span>
      </div>
      <p className="providers-row__address">
        {address ? <Mono>{address}</Mono> : <span>{t('providers.row.defaultAddress')}</span>}
        {!v.base_url && address && (
          <span className="providers-row__default">{t('providers.row.defaultAddress')}</span>
        )}
      </p>
      <ul className="providers-row__keys" aria-label={t('providers.row.keysLabel')}>
        {keys.length === 0 ? (
          <li className="providers-plug providers-plug--empty">{t('providers.row.noKeys')}</li>
        ) : (
          keys.map((k) => (
            <li key={k} className="providers-plug">
              <Mono>{refName(k)}</Mono>
            </li>
          ))
        )}
      </ul>
      <div className="providers-row__actions">
        <Button
          variant="secondary"
          aria-label={t('providers.row.testAria', { id: v.id })}
          busy={p.busy === 'test'}
          disabled={lock && p.busy !== 'test'}
          onClick={p.onTest}
        >
          {t('providers.row.test')}
        </Button>
        {editable ? (
          <Button
            variant="quiet"
            aria-label={t('providers.row.editAria', { id: v.id })}
            disabled={lock}
            onClick={p.onEdit}
          >
            {t('providers.row.edit')}
          </Button>
        ) : (
          <a
            className="providers-row__link"
            href="#/settings"
            aria-label={t('providers.row.settingsAria', { id: v.id })}
          >
            {t('providers.row.settings')}
          </a>
        )}
        <Button
          variant="quiet"
          aria-label={t('providers.row.deleteAria', { id: v.id })}
          busy={p.busy === 'delete'}
          disabled={lock && p.busy !== 'delete'}
          onClick={p.onDelete}
        >
          {t('providers.row.delete')}
        </Button>
      </div>
      {(p.probe || p.error) && (
        <div className="providers-row__result">
          {p.probe && <ProbeReport probe={p.probe} />}
          {p.error && (
            <p className="providers-row__error" role="alert">
              <strong>{t('providers.row.failed')}</strong> <Mono>{p.error.type}</Mono>{' '}
              {p.error.message || t('providers.row.noAnswer')}
            </p>
          )}
        </div>
      )}
    </Strip>
  );
}
