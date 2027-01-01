// SPDX-License-Identifier: Apache-2.0
import { Banner, Button, Dialog } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { ConflictText } from './ConflictText';
import { HandoverFlags } from './HandoverFlags';
import type { useHandover } from './useHandover';

/**
 * The step between "Review in the config editor" and the draft, shown only when there is something
 * to decide: unsaved edits that would be replaced (and which ones), or a key that would go to
 * another address. Otherwise the draft is placed at once. Failures are fixed sentences.
 */
export function HandoverDialog(p: { handover: ReturnType<typeof useHandover> }) {
  const { t } = useTranslation();
  const { phase, confirm, cancel } = p.handover;
  const asking = phase.kind === 'confirm' ? phase : null;
  const failed = phase.kind === 'error' ? phase : null;
  const check = asking && (asking.plan.flags.length > 0 || asking.plan.dropsComments);
  return (
    <>
      <Dialog
        open={asking !== null}
        title={t('handover.title')}
        closeLabel={t('handover.close')}
        onClose={cancel}
      >
        {asking && (
          <div className="cfg-dialog" data-testid="handover-dialog">
            <p className="cfg-dialog__note">{t('handover.intro')}</p>
            {check && (
              <Banner tone="warn" title={t('handover.flags.title')}>
                <HandoverFlags
                  flags={asking.plan.flags}
                  dropsComments={asking.plan.dropsComments}
                />
              </Banner>
            )}
            {asking.replacing && (
              <Banner tone="warn" title={t('handover.replace.title')}>
                {t('handover.replace.body')}
                <ConflictText
                  side="mine"
                  theirs={asking.replacing.saved}
                  mine={asking.replacing.draft}
                />
              </Banner>
            )}
            <div className="cfg-dialog__actions">
              <Button variant={asking.replacing ? 'primary' : 'quiet'} onClick={cancel}>
                {t('handover.cancel')}
              </Button>
              <Button variant={asking.replacing ? 'secondary' : 'primary'} onClick={confirm}>
                {asking.replacing ? t('handover.confirmReplace') : t('handover.confirm')}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog
        open={failed !== null}
        title={t('handover.error.title')}
        closeLabel={t('handover.close')}
        onClose={cancel}
      >
        {failed && (
          <div className="cfg-dialog" data-testid="handover-error">
            <p className="cfg-dialog__note">{t(`handover.error.${failed.code}`)}</p>
            <div className="cfg-dialog__actions">
              <Button variant="primary" onClick={cancel}>
                {t('handover.error.dismiss')}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </>
  );
}
