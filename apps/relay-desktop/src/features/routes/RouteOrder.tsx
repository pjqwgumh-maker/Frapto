// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Mono } from '@frapto/ui';
import { useTranslation } from 'react-i18next';
import { targetId } from './layout';

const ordinal = (i: number): string => `${i + 1}.`;
const GLYPH = { added: '+', moved: '\u2195' } as const;

/**
 * One version of a route's order, small: the number plate and the target, and
 * where it differs from the other version, a marked reason in words (a glyph
 * and a label, never colour alone).
 */
export function RouteOrder(p: {
  name: string;
  targets: readonly Schemas['Target'][];
  other: readonly Schemas['Target'][];
}) {
  const { t } = useTranslation();
  const otherIds = p.other.map(targetId);
  if (p.targets.length === 0) return <p className="ro-empty">{t('routes.conflict.empty')}</p>;
  return (
    <ol className="ro" aria-label={t('routes.conflict.list', { name: p.name })}>
      {p.targets.map((tg, i) => {
        const id = targetId(tg);
        const at = otherIds.indexOf(id);
        const mark = at < 0 ? 'added' : at !== i ? 'moved' : null;
        return (
          <li key={`${id}#${i}`} className="ro__item" data-mark={mark ?? undefined}>
            <Mono className="ro__n">{ordinal(i)}</Mono>
            <Mono className="ro__id" title={id}>
              {id}
            </Mono>
            {mark && (
              <span className="ro__mark">
                <span aria-hidden="true">{GLYPH[mark]}</span> {t(`routes.conflict.${mark}`)}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
