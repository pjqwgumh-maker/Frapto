// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Elements made inert by open dialogs: how many dialogs hold each one, and whether it was
 * inert before the first of them. The last dialog to close puts the original state back.
 */
const held = new Map<Element, { depth: number; wasInert: boolean }>();

function holdOthers(except: Element): () => void {
  const mine: Element[] = [];
  for (const el of Array.from(document.body.children)) {
    if (el === except || el.tagName === 'SCRIPT') continue;
    // The app's one live region is not part of the page behind the dialog: it stays audible.
    if (el.hasAttribute('data-fr-live')) continue;
    // A dialog that sits after this one in the page is on top of it: it stays usable.
    if (el.classList.contains('fr-dialog__scrim') && except.compareDocumentPosition(el) & 4)
      continue;
    const h = held.get(el) ?? { depth: 0, wasInert: el.hasAttribute('inert') };
    h.depth++;
    held.set(el, h);
    el.setAttribute('inert', '');
    mine.push(el);
  }
  return () => {
    for (const el of mine) {
      const h = held.get(el);
      if (!h) continue;
      if (--h.depth > 0) continue;
      held.delete(el);
      if (!h.wasInert) el.removeAttribute('inert');
    }
  };
}

/** Open dialogs, oldest first. Only the last one answers the keyboard. */
const stack: Element[] = [];

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog. Focus moves in on open, Tab and Shift+Tab wrap inside, Escape
 * closes, the page behind does not scroll, and focus returns to whatever had
 * it before the dialog opened. `closeLabel` is the already-translated name of
 * the close button.
 */
export function Dialog(p: {
  open: boolean;
  title: string;
  closeLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(p.onClose);
  onCloseRef.current = p.onClose;

  useEffect(() => {
    if (!p.open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.dataset['frScrollLock'] = 'true';
    const release = scrimRef.current ? holdOthers(scrimRef.current) : undefined;
    const panel = panelRef.current;
    if (panel) stack.push(panel);
    const items = () => Array.from(panel?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    (items()[0] ?? panel)?.focus();

    function onKey(e: KeyboardEvent) {
      if (stack[stack.length - 1] !== panel) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const list = items();
      if (list.length === 0) {
        e.preventDefault();
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement;
      if (!panel?.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const at = panel ? stack.indexOf(panel) : -1;
      if (at >= 0) stack.splice(at, 1);
      release?.();
      delete document.body.dataset['frScrollLock'];
      previous?.focus();
    };
  }, [p.open]);

  if (!p.open) return null;
  return createPortal(
    <div
      ref={scrimRef}
      className="fr-dialog__scrim"
      onMouseDown={(e) => e.target === e.currentTarget && p.onClose()}
    >
      <div
        className="fr-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panelRef}
      >
        <header className="fr-dialog__head">
          <h2 className="fr-dialog__title" id={titleId}>
            {p.title}
          </h2>
          <button
            type="button"
            className="fr-dialog__close"
            aria-label={p.closeLabel}
            onClick={p.onClose}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.75" />
            </svg>
          </button>
        </header>
        <div className="fr-dialog__body">{p.children}</div>
      </div>
    </div>,
    document.body,
  );
}
