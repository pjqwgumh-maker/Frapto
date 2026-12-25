// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Dialog } from '@frapto/ui';
import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import './conflict.css';

export interface PreconditionConflictProps {
  open: boolean;
  /** What this screen was about to save. */
  mine: unknown;
  /** What the server holds now. */
  theirs: unknown;
  render: (v: unknown) => ReactNode;
  onKeepMine(): void;
  onTakeTheirs(): void;
  /** Closing decides nothing: both versions stay as they are. */
  onClose(): void;
  busy?: boolean;
  /** Names for the two choices when "save again / use theirs" does not fit (a delete). */
  keepLabel?: string;
  takeLabel?: string;
  /** Keeping mine is not possible; `note` says why. */
  keepDisabled?: boolean;
  /** Saving over the server's version is the risky choice, so it is not drawn as the safe default. */
  keepVariant?: 'primary' | 'danger';
  note?: ReactNode;
}

/**
 * The server answered 412: the config changed since this screen read it.
 * Nothing is overwritten and nothing is thrown away until a button is pressed.
 */
export function PreconditionConflict(p: PreconditionConflictProps) {
  const { t } = useTranslation();
  const theirsId = useId();
  const mineId = useId();
  return (
    <Dialog
      open={p.open}
      title={t('conflict.title')}
      closeLabel={t('conflict.close')}
      onClose={() => {
        if (!p.busy) p.onClose();
      }}
    >
      <div className="conflict">
        <Banner tone="warn" title={t('conflict.lead')}>
          {t('conflict.body')}
        </Banner>
        {p.note && <Banner tone="info" title={String(p.note)} />}
        <div className="conflict__cols">
          <section className="conflict__col" aria-labelledby={theirsId}>
            <h3 className="conflict__head" id={theirsId}>
              {t('conflict.theirs')}
            </h3>
            <div className="conflict__body">{p.render(p.theirs)}</div>
          </section>
          <section className="conflict__col" aria-labelledby={mineId}>
            <h3 className="conflict__head" id={mineId}>
              {t('conflict.mine')}
            </h3>
            <div className="conflict__body">{p.render(p.mine)}</div>
          </section>
        </div>
        <div className="conflict__actions">
          <Button variant="quiet" disabled={p.busy ?? false} onClick={p.onClose}>
            {t('conflict.later')}
          </Button>
          <Button variant="secondary" busy={p.busy ?? false} onClick={p.onTakeTheirs}>
            {p.takeLabel ?? t('conflict.takeTheirs')}
          </Button>
          <Button
            variant={p.keepVariant ?? 'danger'}
            busy={p.busy ?? false}
            disabled={p.keepDisabled ?? false}
            onClick={p.onKeepMine}
          >
            {p.keepLabel ?? t('conflict.keepMine')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
