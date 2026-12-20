// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Banner, Button, Dialog } from '@frapto/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  categoryOf,
  emptyTarget,
  TargetFields,
  toTarget,
  useTargetChoices,
  validateTarget,
  type Category,
  type TargetDraft,
  type TargetErrors,
} from './TargetFields';

/** Adds one target at the end of the route being edited. Nothing is sent until the order is saved. */
export function AddTargetDialog(p: {
  open: boolean;
  route: string;
  category: Category;
  existing: readonly Schemas['Target'][];
  onAdd: (t: Schemas['Target']) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { providers, models } = useTargetChoices(p.open);
  const [draft, setDraft] = useState<TargetDraft>(emptyTarget);
  const [errors, setErrors] = useState<TargetErrors>({});

  const usable = (providers.data?.providers ?? []).filter((x) => categoryOf(x) === p.category);
  const close = () => {
    setDraft(emptyTarget);
    setErrors({});
    p.onClose();
  };
  const submit = () => {
    const e = validateTarget(draft, p.category, t, p.existing);
    setErrors(e);
    if (e.provider || e.model) return;
    p.onAdd(toTarget(draft, p.category));
    setDraft(emptyTarget);
  };
  const category = t(`routes.category.${p.category}`);

  return (
    <Dialog
      open={p.open}
      title={t('routes.add.title', { name: p.route })}
      closeLabel={t('routes.add.close')}
      onClose={close}
    >
      <form
        className="routes-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {providers.isError && <Banner tone="warn" title={t('routes.add.loadError')} />}
        {providers.isSuccess && usable.length === 0 ? (
          <Banner tone="info" title={t('routes.add.noProviders.title', { category })}>
            {t('routes.add.noProviders.body')}{' '}
            <Link className="routes-link" to="/providers">
              {t('routes.add.noProviders.action')}
            </Link>
          </Banner>
        ) : (
          <TargetFields
            value={draft}
            onChange={(v) => {
              setDraft(v);
              setErrors({});
            }}
            providers={usable}
            models={models}
            category={p.category}
            errors={errors}
          />
        )}
        <div className="routes-dialog__actions">
          <Button variant="quiet" onClick={close}>
            {t('routes.add.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={usable.length === 0}>
            {t('routes.add.submit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
