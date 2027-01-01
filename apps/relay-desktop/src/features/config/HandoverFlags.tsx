// SPDX-License-Identifier: Apache-2.0
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { HandoverFlag } from './handover';

/** One sentence for one flag. The values come from a checked proposal (plain names, references and addresses). */
function sentence(t: TFunction, f: HandoverFlag): string {
  const unset = t('config.proposal.unset');
  const place = (o: string | null) => o ?? t('config.proposal.host.default');
  const one = (v: string | null) => v ?? unset;
  const many = (v: readonly string[]) => (v.length > 0 ? v.join(', ') : unset);
  switch (f.kind) {
    case 'host':
      return t(f.refs.length > 0 ? 'config.proposal.host.keys' : 'config.proposal.host.nokeys', {
        provider: f.provider,
        refs: f.refs.join(', '),
        from: place(f.from),
        to: place(f.to),
      });
    case 'ref':
      return f.where === 'keys'
        ? t('config.proposal.ref.keys', { provider: f.provider, ref: f.ref, host: place(f.host) })
        : t(`config.proposal.ref.headers.${f.change}`, {
            provider: f.provider,
            name: f.name ?? '',
            ref: f.ref,
            host: place(f.host),
          });
    case 'provider':
      return t(
        f.change === 'category'
          ? 'config.proposal.provider.category'
          : `config.proposal.provider.${f.change}.${f.refs.length > 0 ? 'keys' : 'nokeys'}`,
        {
          provider: f.provider,
          from: one(f.from),
          to: one(f.to),
          refs: f.refs.join(', '),
          host: place(f.host),
        },
      );
    case 'keys':
      return t(f.left === 0 ? 'config.proposal.keys.none' : 'config.proposal.keys.some', {
        provider: f.provider,
        refs: f.removed.join(', '),
        count: f.left,
      });
    case 'route':
      return t(`config.proposal.route.${f.change}`, {
        route: f.route,
        from: many(f.from),
        to: many(f.to),
      });
    case 'default':
      return t('config.proposal.default', { slot: f.slot, from: one(f.from), to: one(f.to) });
    case 'alias':
      return t('config.proposal.alias', { name: f.name, from: one(f.from), to: one(f.to) });
  }
}

/**
 * What to look at in a proposal before it is saved: where a key will go, which secret references
 * are new or gone, which routes now send elsewhere, and whether the file's comments are kept.
 * Every line is text; the values come from a checked proposal and are never markup.
 */
export function HandoverFlags(p: { flags: readonly HandoverFlag[]; dropsComments: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className="cfg-flags">
      {p.flags.map((f, i) => (
        <li key={i} className="cfg-flags__item" data-kind={f.kind}>
          {sentence(t, f)}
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
