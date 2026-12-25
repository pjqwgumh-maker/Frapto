// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { useTranslation } from 'react-i18next';
import { lineForPath } from './locate';
import type { EditorMode } from './tomlCheck';

type Problem = Schemas['Problem'];

export interface Item {
  severity: 'error' | 'warning';
  /** The relay's own words, or one of this screen's fixed messages. Never a piece of the typed text. */
  message: string;
  path?: string | undefined;
  line?: number | undefined;
}

/** The relay's problems as list items, each with the line its path points at (when it can be found). */
export function toItems(
  list: readonly Problem[],
  severity: Item['severity'],
  /** The text the paths are looked up in; null when they describe another version (no lines then). */
  text: string | null,
  mode: EditorMode,
): Item[] {
  return list.map((p) => ({
    severity,
    message: p.message,
    path: p.path,
    line: p.path && text !== null ? lineForPath(text, mode, p.path) : undefined,
  }));
}

function Shape({ severity }: { severity: Item['severity'] }) {
  return severity === 'error' ? (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      data-shape="cross"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="6" fill="currentColor" />
      <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="var(--on-lamp-red)" strokeWidth="1.75" />
    </svg>
  ) : (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      data-shape="triangle"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M8 2L14.5 13.5h-13z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M8 6.5v3.25M8 11.25v.75" stroke="currentColor" strokeWidth="1.75" />
    </svg>
  );
}

/**
 * A list of what is wrong with the text. Each one has a shape and a word
 * besides its colour, the relay's message as sent, and a link to its line.
 */
export function Problems(p: { items: readonly Item[]; onGoto(line: number): void }) {
  const { t } = useTranslation();
  if (p.items.length === 0) return null;
  return (
    <ul className="cfg-problems">
      {p.items.map((it, i) => (
        <li className="cfg-problem" data-severity={it.severity} key={`${it.path ?? ''}:${i}`}>
          <Shape severity={it.severity} />
          <div className="cfg-problem__main">
            <p className="cfg-problem__msg">
              <span className="cfg-problem__sev">
                {it.severity === 'error'
                  ? t('config.severity.error')
                  : t('config.severity.warning')}
              </span>{' '}
              {it.message}
            </p>
            {it.path && <p className="cfg-problem__path fr-mono">{it.path}</p>}
          </div>
          {it.line !== undefined && (
            <button
              type="button"
              className="cfg-problem__go"
              aria-label={t('config.problem.goto', { line: it.line })}
              onClick={() => p.onGoto(it.line as number)}
            >
              {t('config.problem.line', { line: it.line })}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
