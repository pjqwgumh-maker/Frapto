// SPDX-License-Identifier: Apache-2.0
//
// The files this conversation touched (Phase 4b T17): not a file tree, only what was named by an action that writes a file, with a
// word for how each one stands. A path is text; one outside the chosen folder carries a flag with a word. What a command changed is
// not listed and the list says so.
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { changedFilesOf, type RailState } from '../../coding/changedFiles';
import type { TurnView } from '../../coding/reducer';
import { PlaceFlag } from './DiffView';
import './diff.css';

const PLUS = '＋';
const MINUS = '－';

const STATE_KEY: Readonly<Record<RailState, string>> = {
  changed: 'coding.rail.state.changed',
  waiting: 'coding.rail.state.waiting',
  running: 'coding.rail.state.running',
  failed: 'coding.rail.state.failed',
  unknown: 'coding.rail.state.unknown',
  kept: 'coding.rail.state.kept',
};
const STATE_MARK: Readonly<Record<RailState, string>> = {
  changed: '■',
  waiting: '◇',
  running: '◌',
  failed: '×',
  unknown: '?',
  kept: '–',
};

export function ChangeRail(p: { turns: readonly TurnView[]; workspace?: string | undefined }) {
  const { t } = useTranslation();
  const title = useId();
  const c = changedFilesOf(p.turns, p.workspace);
  return (
    <section className="fd-rail" aria-labelledby={title}>
      <h2 className="fd-rail__title" id={title}>
        {t('coding.rail.title')}
      </h2>
      {c.files.length === 0 ? (
        <p className="fd-rail__empty">{t('coding.rail.empty')}</p>
      ) : (
        <ul className="fd-rail__list">
          {c.files.map((f) => (
            <li key={f.raw} className="fd-rail__file" data-state={f.state} data-place={f.place}>
              <span className="fd-rail__state">
                <span className="fd-rail__mark" aria-hidden="true">
                  {STATE_MARK[f.state]}
                </span>
                {t(STATE_KEY[f.state])}
              </span>
              <code className="fd-diff__path fd-rail__path fr-mono">{f.path}</code>
              {((f.added ?? 0) > 0 || (f.removed ?? 0) > 0) && (
                <span className="fd-rail__nums">
                  {(f.added ?? 0) > 0 && (
                    <span>
                      <span aria-hidden="true">{PLUS}</span>
                      {f.added === 1
                        ? t('coding.patch.added_one')
                        : t('coding.patch.added_many', { n: f.added })}
                    </span>
                  )}
                  {(f.removed ?? 0) > 0 && (
                    <span>
                      <span aria-hidden="true">{MINUS}</span>
                      {f.removed === 1
                        ? t('coding.patch.removed_one')
                        : t('coding.patch.removed_many', { n: f.removed })}
                    </span>
                  )}
                </span>
              )}
              <PlaceFlag place={f.place} />
            </li>
          ))}
        </ul>
      )}
      {c.more > 0 && <p className="fd-rail__note">{t('coding.rail.more', { n: c.more })}</p>}
      {c.ranCommand && <p className="fd-rail__note">{t('coding.rail.command_note')}</p>}
    </section>
  );
}
