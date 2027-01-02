// SPDX-License-Identifier: Apache-2.0
import { useTranslation } from 'react-i18next';
import { sanitizeShown } from '../../coding/explain';

/** A folder name is at most 120 characters and a path 1,024; each hidden character becomes up to 12 visible ones. */
const NAME_CAP = 1_500;
const PATH_CAP = 13_000;

/** The drawing of a folder tab. Solid: it can be opened. Dashed, with a cross: it cannot be opened now. */
function Tab(p: { usable: boolean }) {
  return (
    <svg
      className="fd-ws__tab"
      data-usable={p.usable ? 'true' : 'false'}
      width="20"
      height="16"
      viewBox="0 0 20 16"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M1.5 3.5a1 1 0 0 1 1-1h5l1.6 2h8.4a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
      {!p.usable && <path d="M7 8.5l6 4M13 8.5l-6 4" className="fd-ws__tabcross" />}
    </svg>
  );
}

/**
 * A folder, as text. Name and path are untrusted (the person chose them, but a hostile project picks its own
 * name): both pass through `sanitizeShown`, so a hidden, reversing or control character shows as a visible
 * code (and a note says so), and both are drawn as text nodes only. The path is its own left-to-right run, so a
 * reversing character cannot reorder what is next to it, and it wraps anywhere instead of widening the page.
 * Only the text is cleaned: what is passed on to the shell is the stored string.
 */
export function FolderLine(p: { path: string; label: string; usable?: boolean }) {
  const { t } = useTranslation();
  const path = sanitizeShown(p.path, PATH_CAP);
  const name = sanitizeShown(p.label, NAME_CAP);
  const cut = Math.max(path.text.lastIndexOf('/'), path.text.lastIndexOf('\\')) + 1;
  const dir = path.text.slice(0, cut);
  const base = path.text.slice(cut);
  return (
    <div className="fd-ws__folder">
      <Tab usable={p.usable !== false} />
      <div className="fd-ws__what">
        <span className="fd-ws__name">{name.text === '' ? path.text : name.text}</span>
        <span className="fd-ws__path" dir="ltr">
          <span className="fd-ws__dir">{dir}</span>
          <span className="fd-ws__base">{base}</span>
        </span>
        {path.hidden + name.hidden > 0 && (
          <span className="fd-ws__hidden">{t('coding.gate.hidden_chars')}</span>
        )}
      </div>
    </div>
  );
}
