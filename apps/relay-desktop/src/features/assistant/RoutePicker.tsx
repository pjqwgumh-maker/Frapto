// SPDX-License-Identifier: Apache-2.0
import { Button, controlClass, Lamp, type LampState } from '@frapto/ui';
import { useId, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import type { RoutesState } from './panelTypes';

export type PanelStatus = 'idle' | 'reading' | 'review' | 'waiting' | 'error' | 'offline';

const LAMP: Record<PanelStatus, LampState> = {
  idle: 'disabled',
  reading: 'degraded',
  review: 'degraded',
  waiting: 'cooling',
  error: 'down',
  offline: 'unknown',
};

/** Which route answers, and the state of the line. The state is a shape and a word, never a colour alone. */
export function RoutePicker(p: {
  routes: RoutesState;
  value: string | undefined;
  onChange(name: string | undefined): void;
  status: PanelStatus;
  disabled: boolean;
  selectRef: Ref<HTMLSelectElement>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const value = p.value !== undefined && p.routes.names.includes(p.value) ? p.value : '';
  return (
    <div className="as-bar">
      <div className="as-bar__route">
        <label htmlFor={id} className="as-bar__label">
          {t('assistant.route.label')}
        </label>
        <select
          id={id}
          ref={p.selectRef}
          className={`${controlClass} as-bar__select`}
          value={value}
          disabled={p.disabled || p.routes.status !== 'ready'}
          onChange={(e) => p.onChange(e.target.value === '' ? undefined : e.target.value)}
        >
          <option value="">{t('assistant.route.placeholder')}</option>
          {p.routes.names.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </div>
      <Lamp state={LAMP[p.status]} label={t(`assistant.status.${p.status}`)} />
      {p.routes.status === 'loading' && <p className="as-note">{t('assistant.route.loading')}</p>}
      {p.routes.status === 'error' && (
        <p className="as-note as-note--row">
          <span>{t('assistant.route.error')}</span>
          <Button variant="secondary" onClick={p.routes.retry}>
            {t('assistant.route.retry')}
          </Button>
        </p>
      )}
    </div>
  );
}
