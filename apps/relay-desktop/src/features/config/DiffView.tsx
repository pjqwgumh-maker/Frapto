// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { Mono } from '@frapto/ui';
import { useTranslation } from 'react-i18next';

type Change = Schemas['Change'];
type Shape = 'add' | 'change' | 'remove';

/** A box with a plus, a tilde or a minus: what happened to the setting, without a colour. */
function Glyph({ shape }: { shape: Shape }) {
  return (
    <svg
      className="cfg-diff__glyph"
      width="18"
      height="18"
      viewBox="0 0 18 18"
      data-shape={shape}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="1"
        y="1"
        width="16"
        height="16"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      {shape === 'add' && (
        <path d="M9 4.75v8.5M4.75 9h8.5" stroke="currentColor" strokeWidth="1.75" />
      )}
      {shape === 'change' && (
        <path
          d="M4.25 10.25q1.75-3.5 3.5-1.25t3.5-1.25"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          transform="translate(1 .75)"
        />
      )}
      {shape === 'remove' && <path d="M4.75 9h8.5" stroke="currentColor" strokeWidth="1.75" />}
    </svg>
  );
}

const SHAPE: Record<string, Shape> = { add: 'add', replace: 'change', remove: 'remove' };

/** Values as the relay sent them (it has already hidden what must not be shown). */
function show(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined) return '';
  return JSON.stringify(v);
}

/**
 * What saving would change, one strip per setting: its path, what it was and
 * what it becomes. `changes` comes from the relay's :diff and is shown as it is.
 */
export function DiffView({ changes, limit = 200 }: { changes: readonly Change[]; limit?: number }) {
  const { t } = useTranslation();
  if (changes.length === 0) return null;
  const shown = changes.slice(0, limit);
  return (
    <div className="cfg-diff">
      <ul className="cfg-diff__list">
        {shown.map((c, i) => {
          const shape = SHAPE[c.op] ?? 'change';
          const label =
            shape === 'add'
              ? t('config.diff.added')
              : shape === 'remove'
                ? t('config.diff.removed')
                : t('config.diff.changed');
          const before = show(c.before);
          const after = show(c.after);
          return (
            <li className="cfg-diff__row" data-shape={shape} key={`${c.path}:${i}`}>
              <Glyph shape={shape} />
              <div className="cfg-diff__main">
                <p className="cfg-diff__head">
                  <span className="cfg-diff__label">{label}</span>
                  <Mono className="cfg-diff__path">{c.path}</Mono>
                </p>
                {(shape === 'change' || shape === 'remove') && (
                  <p className="cfg-diff__value cfg-diff__value--before">
                    <span className="cfg-diff__tag">{t('config.diff.before')}</span>
                    <Mono>{before === '' ? t('config.diff.empty') : before}</Mono>
                  </p>
                )}
                {(shape === 'change' || shape === 'add') && (
                  <p className="cfg-diff__value cfg-diff__value--after">
                    <span className="cfg-diff__tag">{t('config.diff.after')}</span>
                    <Mono>{after === '' ? t('config.diff.empty') : after}</Mono>
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {changes.length > shown.length && (
        <p className="cfg-diff__more">
          {t('config.diff.more', { count: changes.length - shown.length })}
        </p>
      )}
    </div>
  );
}
