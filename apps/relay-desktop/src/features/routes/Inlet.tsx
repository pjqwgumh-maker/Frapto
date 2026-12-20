// SPDX-License-Identifier: Apache-2.0
import { Mono, Strip } from '@frapto/ui';
import { useTranslation } from 'react-i18next';

/**
 * A route as the panel's input: the name a client calls, with a socket on the
 * edge facing the cords. A button, because choosing it is the only thing to do.
 */
export function Inlet(p: {
  name: string;
  category?: string;
  targets: number;
  selected: boolean;
  warnings: string[];
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  return (
    <li className="pb-inlet">
      <Strip as="button" selected={p.selected} onClick={p.onSelect} className="pb-inlet__strip">
        <span className="pb-inlet__text">
          <Mono className="pb-inlet__name" title={p.name}>
            {p.name}
          </Mono>
          <span className="pb-inlet__meta">
            {p.category ? t(`routes.category.${p.category}`) : t('routes.category.chat')}{' '}
            {t('routes.inlet.targets', { count: p.targets })}
          </span>
          {p.warnings.map((w) => (
            <span key={w} className="pb-inlet__warn">
              {w}
            </span>
          ))}
        </span>
        <span
          className="pb-socket"
          data-inlet-socket={p.name}
          data-live={p.selected}
          aria-hidden="true"
        />
      </Strip>
    </li>
  );
}
