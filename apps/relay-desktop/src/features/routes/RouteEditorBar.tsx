// SPDX-License-Identifier: Apache-2.0
import { Button } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { DraftMark } from './editIcons';

/**
 * What the unsaved state is, in words and a shape, and the few things to do
 * about it. Saving is the only primary action; discarding sits beside it.
 */
export function RouteEditorBar(p: {
  name: string;
  dirty: boolean;
  saving: boolean;
  saved: boolean;
  frozen: boolean;
  onSave(): void;
  onDiscard(): void;
  onAdd(): void;
  onDelete(): void;
}) {
  const { t } = useTranslation();
  const text = p.saving
    ? t('routes.edit.status.saving')
    : p.dirty
      ? t('routes.edit.status.dirty')
      : p.saved
        ? t('routes.edit.status.saved')
        : t('routes.edit.status.clean');
  return (
    <div
      className="rbar"
      role="group"
      aria-label={t('routes.edit.group', { name: p.name })}
      data-dirty={p.dirty ? 'true' : 'false'}
    >
      <p className="rbar__status" role="status" aria-live="polite">
        {(p.dirty || p.saved) && <DraftMark unsaved={p.dirty} />}
        <span>{text}</span>
      </p>
      <div className="rbar__actions">
        <Button variant="secondary" disabled={p.frozen || p.saving} onClick={p.onAdd}>
          {t('routes.edit.add')}
        </Button>
        <Button variant="quiet" disabled={p.frozen || p.saving} onClick={p.onDelete}>
          {t('routes.edit.delete')}
        </Button>
        <span className="rbar__sep" aria-hidden="true" />
        <Button variant="quiet" disabled={!p.dirty || p.saving} onClick={p.onDiscard}>
          {t('routes.edit.discard')}
        </Button>
        <Button
          variant="primary"
          busy={p.saving}
          disabled={!p.dirty || p.frozen}
          onClick={p.onSave}
        >
          {t('routes.edit.save')}
        </Button>
      </div>
    </div>
  );
}
