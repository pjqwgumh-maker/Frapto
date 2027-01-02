// SPDX-License-Identifier: Apache-2.0
//
// A proposed change as plain lines (Phase 4b T17): the lines (the Patch bands), the files the change names with a word for each
// (and where each one points, against the folder the person chose), and the fixed notes that say what this screen does NOT show.
//  - the diff is the AI's text. It is read by `parseDiff` (total and bounded) and drawn as React text nodes: no HTML, no link, no
//    editor. Hidden and reversing characters are already visible marks when they reach the bands;
//  - nothing is cut without saying so: "showing X of Y lines", the limit of the text this screen reads, lines cut for length,
//    lines the request itself left out, counts that did not match, a file that is not text;
//  - a path that leaves the chosen folder (or climbs with `..`, or hides a character) is flagged with a word and a mark, never
//    hidden or tidied;
//  - the block is a named group a keyboard can reach and scroll; a long line scrolls inside it. Copying several lines gives plain
//    text in the shape of a diff (`+`, `-`, a space), not the words said to a screen reader.
import { useId, useMemo, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DIFF_FIRST_LINES,
  parseDiffCached,
  type DiffFile,
  type FileChange,
  type PathPlace,
} from '../../coding/diffLines';
import { Patch, type PatchKind, type PatchLabels } from '../../ui/Patch';
import './diff.css';

const PLUS = '＋';
const MINUS = '－';

const CHANGE_KEY: Readonly<Record<FileChange, string>> = {
  modified: 'coding.diff.change.modified',
  added: 'coding.diff.change.added',
  deleted: 'coding.diff.change.deleted',
  renamed: 'coding.diff.change.renamed',
  copied: 'coding.diff.change.copied',
  mode: 'coding.diff.change.mode',
  binary: 'coding.diff.change.binary',
};
const PLACE_KEY: Readonly<Record<Exclude<PathPlace, 'inside'>, string>> = {
  outside: 'coding.diff.place.outside',
  traversal: 'coding.diff.place.traversal',
  unsafe: 'coding.diff.place.unsafe',
  unknown: 'coding.diff.place.unknown',
};
/** The mark of a flag (a shape of its own, so it is not the colour that says it). */
const PLACE_MARK: Readonly<Record<Exclude<PathPlace, 'inside'>, string>> = {
  outside: '↗',
  traversal: '↑',
  unsafe: '∅',
  unknown: '?',
};
const SIGN: Readonly<Record<PatchKind, string>> = { add: '+', del: '-', ctx: ' ', meta: '' };

/** The text of lines as a diff has it: a sign, then the line (notes as they are). Exported for the tests. */
export function plainDiffText(rows: readonly { kind: PatchKind; text: string }[]): string {
  return rows.map((r) => SIGN[r.kind] + r.text).join('\n');
}

export function PlaceFlag(p: { place: PathPlace }) {
  const { t } = useTranslation();
  if (p.place === 'inside') return null;
  return (
    <span className="fd-diff__flag" data-place={p.place}>
      <span className="fd-diff__flag-mark" aria-hidden="true">
        {PLACE_MARK[p.place]}
      </span>
      {t(PLACE_KEY[p.place])}
    </span>
  );
}

function FileRow(p: { file: DiffFile }) {
  const { t } = useTranslation();
  const f = p.file;
  return (
    <li className="fd-diff__file" data-change={f.change} data-place={f.place}>
      <span className="fd-diff__change">{t(CHANGE_KEY[f.change])}</span>
      <code className="fd-diff__path fr-mono">{f.path}</code>
      {f.oldPath !== undefined && (
        <span className="fd-diff__was">
          {t('coding.diff.was')} <code className="fd-diff__path fr-mono">{f.oldPath}</code>
        </span>
      )}
      {(f.added > 0 || f.removed > 0) && (
        <span className="fd-diff__nums">
          {f.added > 0 && (
            <span>
              <span aria-hidden="true">{PLUS}</span>
              {f.added > 1
                ? t('coding.patch.added_many', { n: f.added })
                : t('coding.patch.added_one')}
            </span>
          )}
          {f.removed > 0 && (
            <span>
              <span aria-hidden="true">{MINUS}</span>
              {f.removed > 1
                ? t('coding.patch.removed_many', { n: f.removed })
                : t('coding.patch.removed_one')}
            </span>
          )}
        </span>
      )}
      <PlaceFlag place={f.place} />
    </li>
  );
}

export function DiffView(p: {
  diff: string;
  /** The folder the person chose (an absolute path), to check the paths of the change against. */
  workspace?: string | undefined;
}) {
  const { t } = useTranslation();
  const d = useMemo(() => parseDiffCached(p.diff, p.workspace), [p.diff, p.workspace]);
  const [open, setOpen] = useState(false);
  const id = useId();

  if (d.state === 'empty') return <p className="fd-diff__none">{t('coding.diff.empty')}</p>;

  const cannot = d.state === 'binary' || d.state === 'too_large';
  const shown = open ? d.lines : d.lines.slice(0, DIFF_FIRST_LINES);
  const left = d.lines.length - shown.length;
  const flagged = d.files.some((f) => f.place !== 'inside');
  const showFiles = d.files.length > 1 || flagged || d.files.some((f) => f.change !== 'modified');
  const countLine = !cannot && shown.length < d.total;
  const labels: PatchLabels = {
    region: t('coding.work.diff_region'),
    add: t('coding.patch.add'),
    del: t('coding.patch.del'),
    ctx: t('coding.patch.ctx'),
    meta: t('coding.patch.meta'),
    added: (n) => (n === 1 ? t('coding.patch.added_one') : t('coding.patch.added_many', { n })),
    removed: (n) =>
      n === 1 ? t('coding.patch.removed_one') : t('coding.patch.removed_many', { n }),
  };

  const notes: string[] = [];
  if (flagged) notes.push(t('coding.diff.place_warn'));
  if (d.state === 'binary') notes.push(t('coding.diff.binary'));
  if (d.state === 'too_large') notes.push(t('coding.diff.too_large'));
  if (d.inputCut || d.linesDropped > 0) notes.push(t('coding.diff.cut_input'));
  if (d.cutLines > 0) notes.push(t('coding.diff.cut_lines', { n: d.cutLines }));
  if (d.serverCut) notes.push(t('coding.diff.cut_server'));
  if (d.countsOff) notes.push(t('coding.diff.counts'));
  if (d.hidden > 0) notes.push(t('coding.warn.hidden'));

  // Several lines copied give a diff as plain text; a piece of one line is copied as the browser does it.
  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    const box = e.currentTarget.querySelector('.fd-patch__scroll');
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !box) return;
    if (!box.contains(sel.anchorNode) || !box.contains(sel.focusNode)) return;
    const rows = [...box.querySelectorAll<HTMLElement>('.fd-patch__row')].filter((r) =>
      sel.containsNode(r, true),
    );
    const within = rows.length === 1 && rows[0]!.querySelector('code')?.contains(sel.anchorNode);
    if (rows.length === 0 || within) return;
    const text = plainDiffText(
      rows.map((r) => ({
        kind: (r.dataset['kind'] ?? 'meta') as PatchKind,
        text: r.querySelector('code')?.textContent ?? '',
      })),
    );
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  };
  // Select-all inside the block selects the block, not the page.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    if (
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === 'a' &&
      el.classList.contains('fd-patch__scroll')
    ) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = window.getSelection();
      s?.removeAllRanges();
      s?.addRange(r);
      e.preventDefault();
    }
  };

  return (
    <div className="fd-diff" id={id} data-state={d.state} onCopy={onCopy} onKeyDown={onKeyDown}>
      {showFiles && (
        <ul className="fd-diff__files" aria-label={t('coding.diff.files')}>
          {d.files.map((f, i) => (
            <FileRow key={i} file={f} />
          ))}
        </ul>
      )}
      {d.filesDropped > 0 && (
        <p className="fd-diff__note">{t('coding.diff.files_more', { n: d.filesDropped })}</p>
      )}
      {!cannot && (
        <Patch lines={shown} labels={labels} totals={{ added: d.added, removed: d.removed }} />
      )}
      {countLine && (
        <p className="fd-diff__count">
          {t('coding.diff.showing', { shown: shown.length, total: d.total })}
        </p>
      )}
      {!cannot && d.lines.length > DIFF_FIRST_LINES && (
        <button
          type="button"
          className="fd-diff__fold"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? t('coding.diff.less') : t('coding.diff.more', { n: left })}
        </button>
      )}
      {notes.length > 0 && (
        <ul className="fd-diff__notes">
          {notes.map((n) => (
            <li key={n} className="fd-diff__note">
              {n}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
