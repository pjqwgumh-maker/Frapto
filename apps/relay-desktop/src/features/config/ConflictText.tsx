// SPDX-License-Identifier: Apache-2.0
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { diffRows, splitLines, type DiffRow } from './lines';

/** Lines of context kept around a difference; longer runs of equal lines are folded. */
const CONTEXT = 2;
/** At most this many rows are drawn per side. */
const MAX_ROWS = 400;

type Item = { kind: 'row'; row: DiffRow } | { kind: 'fold'; count: number };

function fold(rows: DiffRow[]): Item[] {
  const near = new Array<boolean>(rows.length).fill(false);
  rows.forEach((r, i) => {
    if (r.kind === 'same') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++) {
      near[k] = true;
    }
  });
  const out: Item[] = [];
  let run = 0;
  rows.forEach((r, i) => {
    if (r.kind === 'same' && !near[i]) {
      run++;
      return;
    }
    if (run > 0) out.push({ kind: 'fold', count: run });
    run = 0;
    out.push({ kind: 'row', row: r });
  });
  if (run > 0) out.push({ kind: 'fold', count: run });
  return out;
}

/**
 * One side of the comparison: that side's own lines, the ones the other side
 * does not have marked with a word and a shape, long equal stretches folded.
 */
export function ConflictText(p: { side: 'theirs' | 'mine'; theirs: string; mine: string }) {
  const { t } = useTranslation();
  const items = useMemo(() => {
    const rows = diffRows(splitLines(p.theirs), splitLines(p.mine)).filter(
      (r) => r.kind === 'same' || r.kind === p.side,
    );
    return fold(rows);
  }, [p.theirs, p.mine, p.side]);

  let drawn = 0;
  let skipped = 0;
  return (
    <div className="cfg-ct" data-side={p.side}>
      <ol
        className="cfg-ct__lines"
        tabIndex={0}
        aria-label={p.side === 'theirs' ? t('config.conflict.theirs') : t('config.conflict.mine')}
      >
        {items.map((it, i) => {
          if (it.kind === 'fold') {
            return (
              <li className="cfg-ct__fold" key={`f${i}`}>
                {t('config.conflict.unchanged', { count: it.count })}
              </li>
            );
          }
          if (drawn >= MAX_ROWS) {
            if (it.row.kind !== 'same') skipped++;
            return null;
          }
          drawn++;
          const r = it.row;
          const n = p.side === 'theirs' ? r.theirsLine : r.mineLine;
          const differs = r.kind !== 'same';
          return (
            <li className="cfg-ct__row" data-differs={differs ? 'true' : undefined} key={`r${i}`}>
              <span className="cfg-ct__no" aria-label={t('config.conflict.line', { line: n })}>
                {n}
              </span>
              <span className="cfg-ct__mark" aria-hidden={differs ? undefined : 'true'}>
                {differs ? (
                  <>
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      aria-hidden="true"
                      focusable="false"
                    >
                      <path d="M6 1L11 6 6 11 1 6z" fill="currentColor" />
                    </svg>
                    <span className="fr-sr">{t('config.conflict.differs')}</span>
                  </>
                ) : null}
              </span>
              <code className="cfg-ct__text">{r.text === '' ? ' ' : r.text}</code>
            </li>
          );
        })}
      </ol>
      {skipped > 0 && (
        <p className="cfg-diff__more">{t('config.conflict.more', { count: skipped })}</p>
      )}
    </div>
  );
}
