// SPDX-License-Identifier: Apache-2.0
import { Banner, Provenance } from '@frapto/ui';
import { forwardRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { DraftSource } from './configStore';
import { HandoverFlags } from './HandoverFlags';

/**
 * Shown above the editor while the draft is a proposal the assistant made. It is the look of any
 * other notice (a Banner) with the provenance stamp; the relay's own facts (the diff) stay in the
 * column beside the editor and are never inside this.
 */
export const ProposalNotice = forwardRef<HTMLDivElement, { source: DraftSource }>(
  function ProposalNotice({ source }, ref) {
    const { t } = useTranslation();
    const check = source.flags.length > 0 || source.dropsComments;
    return (
      <div className="cfg-proposal" ref={ref} tabIndex={-1} data-testid="proposal-notice">
        <Banner tone="info" title={t('config.proposal.title')}>
          <span className="cfg-proposal__stamp">
            <Provenance label={t('assistant.stamp')} />
          </span>
          {t('config.proposal.body')} {t('config.proposal.nodelete')}
        </Banner>
        {check && (
          <Banner tone="warn" title={t('config.proposal.check')}>
            <HandoverFlags flags={source.flags} dropsComments={source.dropsComments} />
          </Banner>
        )}
      </div>
    );
  },
);
