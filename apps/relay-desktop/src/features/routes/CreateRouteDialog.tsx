// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog, Field, controlClass } from '@frapto/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnection } from '../../app/connection/useConnectionState';
import { qk } from '../../app/queries/keys';
import { errorLine } from './saveRoute';
import {
  categoryOf,
  emptyTarget,
  TargetFields,
  toTarget,
  useTargetChoices,
  validateTarget,
  type TargetDraft,
  type TargetErrors,
} from './TargetFields';

/** Names follow the server's rule; checking here saves a round trip, the server still decides. */
export const ROUTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A route needs a name and one target to start with; more are added by dragging them into order. */
export function CreateRouteDialog(p: {
  open: boolean;
  existing: readonly string[];
  onCreated: (name: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { client } = useConnection();
  const qc = useQueryClient();
  const { providers, models } = useTargetChoices(p.open);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<TargetDraft>(emptyTarget);
  const [nameError, setNameError] = useState<string | undefined>();
  const [errors, setErrors] = useState<TargetErrors>({});
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<AdminApiError | null>(null);
  const [unknown, setUnknown] = useState(false);

  const all = providers.data?.providers ?? [];
  const chosen = all.find((x) => x.id === draft.provider);
  const category = chosen ? categoryOf(chosen) : null;

  const reset = () => {
    setName('');
    setDraft(emptyTarget);
    setNameError(undefined);
    setErrors({});
    setRefused(null);
    setUnknown(false);
  };
  const close = () => {
    if (busy) return;
    reset();
    p.onClose();
  };

  async function submit() {
    if (!client || busy) return;
    const n = name.trim();
    let nErr: string | undefined;
    if (!ROUTE_NAME.test(n)) nErr = t('routes.create.error.name');
    else if (p.existing.includes(n)) nErr = t('routes.create.error.exists', { name: n });
    setNameError(nErr);
    const e = validateTarget(draft, category ?? 'chat', t, []);
    setErrors(e);
    if (nErr || e.provider || e.model) return;

    const route: Schemas['Route'] = {
      name: n,
      category: category ?? 'chat',
      strategy: 'priority',
      targets: [toTarget(draft, category ?? 'chat')],
    };
    setBusy(true);
    setRefused(null);
    setUnknown(false);
    try {
      await client.createRoute(route);
      await qc.invalidateQueries({ queryKey: qk.routes });
      void qc.invalidateQueries({ queryKey: qk.health });
      void qc.invalidateQueries({ queryKey: qk.config });
      reset();
      p.onCreated(n);
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        setNameError(t('routes.create.error.exists', { name: n }));
        void qc.invalidateQueries({ queryKey: qk.routes });
      } else if (err instanceof AdminApiError && err.status !== 504) {
        setRefused(err);
      } else if (err instanceof AdminApiError || err instanceof NetworkError) {
        // The answer was lost: the route may exist. Look again before saying anything.
        setUnknown(true);
        void qc.invalidateQueries({ queryKey: qk.routes });
      } else setUnknown(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={p.open}
      title={t('routes.create.title')}
      closeLabel={t('routes.create.close')}
      onClose={close}
    >
      <form
        className="routes-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field
          label={t('routes.create.name')}
          hint={t('routes.create.nameHint')}
          {...(nameError ? { error: nameError } : {})}
        >
          {(id, aria) => (
            <input
              id={id}
              className={controlClass}
              {...aria}
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(undefined);
              }}
            />
          )}
        </Field>
        <fieldset className="routes-dialog__first">
          <legend>{t('routes.create.first')}</legend>
          <TargetFields
            value={draft}
            onChange={(v) => {
              setDraft(v);
              setErrors({});
            }}
            providers={all}
            models={models}
            category={category}
            errors={errors}
          />
        </fieldset>
        {refused && (
          <Banner tone="warn" title={t('routes.create.refused')}>
            <span className="routes-detail">{errorLine(refused)}</span>
            {refused.problems.length > 0 && (
              <ul className="routes-problems">
                {refused.problems.map((pr) => (
                  <li key={`${pr.path ?? ''}${pr.message}`}>{pr.message}</li>
                ))}
              </ul>
            )}
          </Banner>
        )}
        {unknown && (
          <Banner tone="warn" title={t('routes.create.unknownTitle')}>
            {t('routes.create.unknownBody', { name: name.trim() })}
          </Banner>
        )}
        <div className="routes-dialog__actions">
          <Button variant="quiet" disabled={busy} onClick={close}>
            {t('routes.create.cancel')}
          </Button>
          <Button variant="primary" type="submit" busy={busy}>
            {t('routes.create.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
