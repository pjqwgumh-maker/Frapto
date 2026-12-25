// SPDX-License-Identifier: Apache-2.0
import { Annotation, Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  lineNumbers,
  type DecorationSet,
} from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { editorTheme } from './cmTheme';
import { highlighter } from './highlight';
import type { ProblemLine } from './useConfigEditor';
import type { EditorMode } from './tomlCheck';

export interface EditorHandle {
  /** Moves the cursor to the start of a line (1-based), scrolls it into view and focuses the editor. */
  goToLine(line: number): void;
  focus(): void;
}

export interface EditorProps {
  value: string;
  onChange(text: string): void;
  mode: EditorMode;
  /** The accessible name of the text area. */
  label: string;
  /** The hint about leaving the editor. A reference by id cannot cross the shadow root, so the text itself is given. */
  description?: string;
  readOnly?: boolean;
  /** Lines to mark, with the shape and words of their severity elsewhere on the screen. */
  marks?: readonly ProblemLine[];
  /** Words for the two marker shapes (read by nobody: gutters are hidden from assistive tech). */
  className?: string;
}

const external = Annotation.define<boolean>();
const setMarks = StateEffect.define<readonly ProblemLine[]>();

class Shape extends GutterMarker {
  constructor(readonly severity: 'error' | 'warning') {
    super();
  }
  override eq(other: GutterMarker) {
    return other instanceof Shape && other.severity === this.severity;
  }
  override toDOM() {
    const s = document.createElement('span');
    s.className = `cm-mark-${this.severity}`;
    // A cross for an error, a triangle for a warning: the shape says it without the colour.
    s.textContent = this.severity === 'error' ? '\u00d7' : '\u25b2';
    return s;
  }
}

const marksField = StateField.define<{ lines: readonly ProblemLine[] }>({
  create: () => ({ lines: [] }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return { lines: e.value };
    return v;
  },
});

const lineDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    for (const e of tr.effects) {
      if (e.is(setMarks)) {
        const ranges = [];
        const seen = new Set<number>();
        for (const m of [...e.value].sort((a, b) => a.line - b.line)) {
          if (m.line < 1 || m.line > tr.state.doc.lines || seen.has(m.line)) continue;
          seen.add(m.line);
          ranges.push(
            Decoration.line({ class: `cm-problem-${m.severity}` }).range(
              tr.state.doc.line(m.line).from,
            ),
          );
        }
        return Decoration.set(ranges);
      }
    }
    return tr.docChanged ? set.map(tr.changes) : set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const problemGutter = gutter({
  class: 'cm-problems',
  lineMarker(view, line) {
    const n = view.state.doc.lineAt(line.from).number;
    const hits = view.state.field(marksField).lines.filter((m) => m.line === n);
    if (hits.length === 0) return null;
    return new Shape(hits.some((h) => h.severity === 'error') ? 'error' : 'warning');
  },
  lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setMarks))),
  initialSpacer: () => new Shape('error'),
});

/**
 * Where CodeMirror's styles go. A page under `style-src 'self'` refuses the
 * `<style>` element CodeMirror adds to the document; inside a shadow root it
 * uses a constructed stylesheet (adoptedStyleSheets) instead, which the policy
 * allows. Browsers without that (and jsdom) take the plain element.
 */
function mountPoint(host: HTMLElement): HTMLElement {
  const canAdopt =
    typeof document !== 'undefined' &&
    'adoptedStyleSheets' in document &&
    typeof CSSStyleSheet !== 'undefined' &&
    'replaceSync' in CSSStyleSheet.prototype &&
    typeof host.attachShadow === 'function';
  if (!canAdopt) return host;
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  root.replaceChildren();
  const inner = document.createElement('div');
  inner.style.height = '100%';
  root.appendChild(inner);
  return inner;
}

/** A small undo stack kept in memory: the editor has no history extension (not among the app's dependencies). */
class History {
  private undo: string[] = [];
  private redo: string[] = [];
  private lastAt = 0;
  private chars = 0;
  record(before: () => string, now: number) {
    if (this.undo.length === 0 || now - this.lastAt > 800) {
      const b = before();
      this.undo.push(b);
      this.chars += b.length;
      while (this.undo.length > 100 || this.chars > 16_000_000) {
        this.chars -= (this.undo.shift() as string).length;
      }
    }
    this.lastAt = now;
    this.redo = [];
  }
  back(current: string): string | undefined {
    const t = this.undo.pop();
    if (t === undefined) return undefined;
    this.chars -= t.length;
    this.redo.push(current);
    this.lastAt = 0;
    return t;
  }
  forward(current: string): string | undefined {
    const t = this.redo.pop();
    if (t === undefined) return undefined;
    this.undo.push(current);
    this.chars += current.length;
    this.lastAt = 0;
    return t;
  }
  clear() {
    this.undo = [];
    this.redo = [];
    this.chars = 0;
  }
}

export const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(p, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChange = useRef(p.onChange);
  onChange.current = p.onChange;
  const lang = useRef(new Compartment());
  const ro = useRef(new Compartment());
  const attrs = useRef(new Compartment());
  const history = useRef(new History());
  const last = useRef(p.value);

  useImperativeHandle(ref, () => ({
    goToLine(line) {
      const v = viewRef.current;
      if (!v) return;
      const n = Math.min(Math.max(1, line), v.state.doc.lines);
      const at = v.state.doc.line(n).from;
      v.dispatch({
        selection: { anchor: at },
        effects: EditorView.scrollIntoView(at, { y: 'center' }),
      });
      v.focus();
    },
    focus: () => viewRef.current?.focus(),
  }));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const parent = mountPoint(host);
    const step = (v: EditorView, redo: boolean) => {
      const cur = v.state.doc.toString();
      const t = redo ? history.current.forward(cur) : history.current.back(cur);
      if (t === undefined) return;
      const head = Math.min(v.state.selection.main.head, t.length);
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: t },
        selection: { anchor: head },
        annotations: external.of(true),
      });
      last.current = t;
      onChange.current(t);
    };
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: last.current,
        extensions: [
          lineNumbers(),
          marksField,
          lineDecorations,
          problemGutter,
          editorTheme,
          lang.current.of(highlighter('toml')),
          ro.current.of(EditorState.readOnly.of(false)),
          attrs.current.of([]),
          EditorView.contentAttributes.of({
            spellcheck: 'false',
            tabindex: '0',
            autocapitalize: 'off',
            autocorrect: 'off',
          }),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            if (u.transactions.some((t) => t.annotation(external))) return;
            history.current.record(() => u.startState.doc.toString(), Date.now());
            const t = u.state.doc.toString();
            last.current = t;
            onChange.current(t);
          }),
          // No history extension: undo and redo are the editor's own, in memory. Tab is not
          // bound, so it always moves focus on to the next control.
          EditorView.domEventHandlers({
            keydown(e, v) {
              const mod = e.ctrlKey || e.metaKey;
              if (!mod || e.altKey) return false;
              // Keys pressed while an IME composes belong to the IME.
              if (e.isComposing || v.composing) return false;
              const key = e.key.toLowerCase();
              // The editor draws only the lines near the viewport, so the browser's own
              // Ctrl+End / Ctrl+Home / Ctrl+A would stop at the last drawn line.
              const to =
                key === 'end' || (e.metaKey && key === 'arrowdown')
                  ? v.state.doc.length
                  : key === 'home' || (e.metaKey && key === 'arrowup')
                    ? 0
                    : undefined;
              if (to !== undefined) {
                const anchor = e.shiftKey ? v.state.selection.main.anchor : to;
                v.dispatch({ selection: { anchor, head: to }, scrollIntoView: true });
                e.preventDefault();
                return true;
              }
              if (key === 'a' && !e.shiftKey) {
                v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } });
                e.preventDefault();
                return true;
              }
              if (key !== 'z' && key !== 'y') return false;
              step(v, (key === 'z' && e.shiftKey) || key === 'y');
              e.preventDefault();
              return true;
            },
            // Undo from the browser's or the OS's own menu goes the same way.
            beforeinput(e, v) {
              if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return false;
              if (e.isComposing || v.composing) return false;
              step(v, e.inputType === 'historyRedo');
              e.preventDefault();
              return true;
            },
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // The text, when it was changed from outside the editor (a mode switch, revert, "use the server version").
  useEffect(() => {
    const v = viewRef.current;
    if (!v || p.value === last.current) return;
    last.current = p.value;
    history.current.clear();
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: p.value },
      annotations: external.of(true),
    });
  }, [p.value]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: lang.current.reconfigure(highlighter(p.mode)) });
  }, [p.mode]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        ro.current.reconfigure(EditorState.readOnly.of(p.readOnly ?? false)),
        attrs.current.reconfigure(
          EditorView.contentAttributes.of({
            role: 'textbox',
            'aria-multiline': 'true',
            'aria-label': p.label,
            ...(p.description ? { 'aria-description': p.description } : {}),
            ...(p.readOnly ? { 'aria-readonly': 'true' } : {}),
          }),
        ),
      ],
    });
  }, [p.readOnly, p.label, p.description]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: setMarks.of(p.marks ?? []) });
  }, [p.marks, p.value]);

  return (
    <div
      ref={hostRef}
      className={p.className ? `cfg-cm ${p.className}` : 'cfg-cm'}
      data-mode={p.mode}
    />
  );
});
