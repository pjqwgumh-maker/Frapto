// SPDX-License-Identifier: Apache-2.0

export type PatchKind = 'add' | 'del' | 'ctx' | 'meta';

/** One line of a diff. `text` is the line without its leading + or -. It is untrusted and is only ever text. */
export interface PatchLine {
  kind: PatchKind;
  text: string;
}

export interface PatchLabels {
  /** The name of the scrolling block, e.g. "Changes to README.md". */
  region: string;
  /** The word for each kind of line, said to a screen reader before the line. */
  add: string;
  del: string;
  ctx: string;
  meta: string;
  /** "3 lines added", "1 line removed": shown on screen above the lines, beside the + and - glyphs. */
  added: (n: number) => string;
  removed: (n: number) => string;
}

const SIGN: Record<PatchKind, string> = { add: '＋', del: '－', ctx: '·', meta: '@' };

/** A kind this file does not know is a note (`meta`): it is never drawn as an addition or a removal. */
function kindOf(v: unknown): PatchKind {
  return v === 'add' || v === 'del' || v === 'ctx' ? v : 'meta';
}

/**
 * A diff as bands of text: each line starts with a glyph (＋ －) and, for a screen reader, a word; the band's
 * colour and its edge (solid for added, dashed for removed) only repeat them. Above the lines a legend says in
 * words how many were added and removed. Lines keep their spaces and never wrap: a long line scrolls inside
 * this block (which a keyboard can reach), the glyph stays at the left edge while it does.
 * Every line is a React text node: nothing from the diff is parsed, decoded, linked or run.
 */
export function Patch(p: {
  lines: readonly PatchLine[];
  labels: PatchLabels;
  /**
   * How many lines the whole diff added and removed, when only its first lines are given here (the rest is
   * behind a button). A value that is not a count is ignored and the lines given are counted.
   */
  totals?: { added: number; removed: number };
}) {
  let added = 0;
  let removed = 0;
  const rows = p.lines.map((line, i) => {
    const kind = kindOf(line.kind);
    if (kind === 'add') added++;
    if (kind === 'del') removed++;
    return (
      <li key={i} className="fd-patch__row" data-kind={kind}>
        <span className="fd-patch__sign" aria-hidden="true">
          {SIGN[kind]}
        </span>
        <span className="fd-patch__word fr-sr">{p.labels[kind]}</span>
        <code className="fd-patch__text fr-mono">{line.text}</code>
      </li>
    );
  });
  const count = (v: unknown, own: number): number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : own;
  added = count(p.totals?.added, added);
  removed = count(p.totals?.removed, removed);
  return (
    <div className="fd-patch">
      {(added > 0 || removed > 0) && (
        <p className="fd-patch__sum">
          {added > 0 && (
            <span className="fd-patch__count" data-kind="add">
              <span className="fd-patch__mark" aria-hidden="true">
                {SIGN.add}
              </span>
              {p.labels.added(added)}
            </span>
          )}
          {removed > 0 && (
            <span className="fd-patch__count" data-kind="del">
              <span className="fd-patch__mark" aria-hidden="true">
                {SIGN.del}
              </span>
              {p.labels.removed(removed)}
            </span>
          )}
        </p>
      )}
      <div className="fd-patch__scroll" role="group" aria-label={p.labels.region} tabIndex={0}>
        <ol className="fd-patch__lines">{rows}</ol>
      </div>
    </div>
  );
}
