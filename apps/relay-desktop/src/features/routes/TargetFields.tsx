// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Field, controlClass } from '@frapto/ui';
import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';

type ProviderView = Schemas['ProviderView'];
type Target = Schemas['Target'];
export type Category = NonNullable<Schemas['Route']['category']>;

export const categoryOf = (p: ProviderView): Category =>
  (p.category ?? p.effective.category) as Category;

/** The providers a target can point at, and the models Relay has synced (a suggestion list, never required). */
export function useTargetChoices(enabled: boolean) {
  const { client } = useConnection();
  const providers = useQuery({
    queryKey: qk.providers,
    queryFn: ({ signal }) =>
      client ? client.listProviders({ signal }) : Promise.reject(new Error('offline')),
    enabled: enabled && client !== null,
  });
  const models = useQuery({
    queryKey: ['models'],
    queryFn: ({ signal }) =>
      client ? client.listModels({ signal }) : Promise.reject(new Error('offline')),
    enabled: enabled && client !== null,
    retry: false,
  });
  return { providers, models: models.data?.models ?? [] };
}

export interface TargetDraft {
  provider: string;
  model: string;
}
export const emptyTarget: TargetDraft = { provider: '', model: '' };

/** The target a draft stands for: `provider/model` for chat, the provider alone otherwise. */
export function toTarget(d: TargetDraft, category: Category): Target {
  return category === 'chat'
    ? { model: `${d.provider}/${d.model.trim()}` }
    : { provider: d.provider };
}

export type TargetErrors = { provider?: string; model?: string };

export function validateTarget(
  d: TargetDraft,
  category: Category,
  t: TFunction,
  existing: readonly Target[],
): TargetErrors {
  const e: TargetErrors = {};
  if (!d.provider) e.provider = t('routes.add.error.provider');
  else if (category === 'chat' && d.model.trim() === '') e.model = t('routes.add.error.model');
  else {
    const made = toTarget(d, category);
    const id = made.model ?? made.provider ?? '';
    if (existing.some((x) => (x.model ?? x.provider) === id)) {
      e.provider = t('routes.add.error.duplicate', { id });
    }
  }
  return e;
}

/** Provider, then model. Search, image and video routes call the provider itself, so they ask for no model. */
export function TargetFields(p: {
  value: TargetDraft;
  onChange: (v: TargetDraft) => void;
  providers: ProviderView[];
  models: { provider: string; model: string }[];
  category: Category | null;
  errors: TargetErrors;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const needsModel = p.category === 'chat' || p.category === null;
  const suggestions = p.models.filter((m) => m.provider === p.value.provider).slice(0, 200);
  return (
    <>
      <Field
        label={t('routes.add.provider')}
        {...(p.errors.provider ? { error: p.errors.provider } : {})}
      >
        {(id, aria) => (
          <select
            id={id}
            className={controlClass}
            {...aria}
            value={p.value.provider}
            onChange={(e) => p.onChange({ provider: e.target.value, model: '' })}
          >
            <option value="">{t('routes.add.providerPick')}</option>
            {p.providers.map((x) => (
              <option key={x.id} value={x.id}>
                {[x.id, `(${t(`routes.category.${categoryOf(x)}`)})`].join(' ')}
              </option>
            ))}
          </select>
        )}
      </Field>
      {needsModel ? (
        <Field
          label={t('routes.add.model')}
          hint={t('routes.add.modelHint')}
          {...(p.errors.model ? { error: p.errors.model } : {})}
        >
          {(id, aria) => (
            <>
              <input
                id={id}
                className={controlClass}
                {...aria}
                type="text"
                list={listId}
                autoComplete="off"
                spellCheck={false}
                value={p.value.model}
                onChange={(e) => p.onChange({ ...p.value, model: e.target.value })}
              />
              <datalist id={listId}>
                {suggestions.map((m) => (
                  <option key={m.model} value={m.model} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      ) : (
        <p className="routes-dialog__note">
          {t('routes.add.providerOnly', { category: t(`routes.category.${p.category}`) })}
        </p>
      )}
    </>
  );
}
