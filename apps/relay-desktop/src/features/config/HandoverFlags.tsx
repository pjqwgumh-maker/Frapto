// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from 'react-i18next';
import type { HandoverFlag } from './handover';

/**
 * What to look at in a proposal before it is saved: where a key will go, which secret references
 * are new, and whether the file's comments are kept. Every line is text; the values come from a
 * checked proposal (plain references, plain addresses) and are never markup.
 */
export function HandoverFlags(p: { flags: readonly HandoverFlag[]; dropsComments: boolean }) {
  const { t } = useTranslation();
  const place = (o: string | null) => o ?? t('config.proposal.host.default');
  return (
    <ul className="cfg-flags">
      {p.flags.map((f, i) => (
        <li key={i} className="cfg-flags__item" data-kind={f.kind}>
          {f.kind === 'host'
            ? t(f.refs.length > 0 ? 'config.proposal.host.keys' : 'config.proposal.host.nokeys', {
                provider: f.provider,
                refs: f.refs.join(', '),
                from: place(f.from),
                to: place(f.to),
              })
            : f.where === 'keys'
              ? t('config.proposal.ref.keys', {
                  provider: f.provider,
                  ref: f.ref,
                  host: place(f.host),
                })
              : t(`config.proposal.ref.headers.${f.change}`, {
                  provider: f.provider,
                  name: f.name ?? '',
                  ref: f.ref,
                  host: place(f.host),
                })}
        </li>
      ))}
      {p.dropsComments && (
        <li className="cfg-flags__item" data-kind="comments">
          {t('config.proposal.comments')}
        </li>
      )}
    </ul>
  );
}
