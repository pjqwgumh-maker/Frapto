// SPDX-License-Identifier: Apache-2.0
import { RangeSetBuilder } from '@codemirror/state';
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
} from '@codemirror/view';
import type { EditorMode } from './tomlCheck';

/**
 * Syntax colours for the two formats. The language packages colour through
 * `@lezer/highlight` tags, which this app does not depend on, and the colours
 * here are design tokens anyway: a line is cut into a few kinds of piece, and
 * each kind is a class that the editor theme paints.
 */
export type Kind = 'comment' | 'table' | 'key' | 'string' | 'number';
export interface Piece {
  from: number;
  to: number;
  kind: Kind;
}

const STRING = /"(?:[^"\\]|\\.)*"?|'[^']*'?/y;
const NUMBER = /[-+]?(?:\d[\d_]*(?:[.:\-T][\dZ:.+\-_]*)*|inf|nan)(?![\w])/y;
const WORD = /(?:true|false|null)\b/y;

/** Pieces of one line of TOML. Offsets are within the line. */
export function tomlPieces(line: string): Piece[] {
  const out: Piece[] = [];
  const trimmed = line.trimStart();
  const lead = line.length - trimmed.length;
  if (trimmed.startsWith('#')) return [{ from: lead, to: line.length, kind: 'comment' }];
  let i = 0;
  const table = /^\[\[?[^\]]*\]?\]?/.exec(trimmed);
  if (table) {
    out.push({ from: lead, to: lead + table[0].length, kind: 'table' });
    i = lead + table[0].length;
  } else {
    const key =
      /^((?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=/.exec(
        trimmed,
      );
    if (key) {
      out.push({ from: lead, to: lead + (key[1] as string).length, kind: 'key' });
      i = lead + (key[0] as string).length;
    }
  }
  while (i < line.length) {
    const c = line[i] as string;
    if (c === '#') {
      out.push({ from: i, to: line.length, kind: 'comment' });
      break;
    }
    let m: RegExpExecArray | null = null;
    let kind: Kind | null = null;
    if (c === '"' || c === "'") {
      STRING.lastIndex = i;
      m = STRING.exec(line);
      kind = 'string';
    } else if (/[-+\d]/.test(c) || /[ftin]/.test(c)) {
      NUMBER.lastIndex = i;
      m = NUMBER.exec(line);
      kind = 'number';
      if (!m) {
        WORD.lastIndex = i;
        m = WORD.exec(line);
      }
    }
    if (m && kind) {
      out.push({ from: i, to: i + m[0].length, kind });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(c)) {
      // An inline-table key such as `model` in { model = "x" }.
      const k = /[A-Za-z0-9_-]+(?=\s*=)/y;
      k.lastIndex = i;
      const km = k.exec(line);
      if (km) out.push({ from: i, to: i + km[0].length, kind: 'key' });
      i += km ? km[0].length : 1;
    } else i++;
  }
  return out;
}

/** Pieces of one line of JSON. */
export function jsonPieces(line: string): Piece[] {
  const out: Piece[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i] as string;
    if (c === '"') {
      STRING.lastIndex = i;
      const m = STRING.exec(line);
      const len = m ? m[0].length : 1;
      const after = line.slice(i + len).trimStart();
      out.push({ from: i, to: i + len, kind: after.startsWith(':') ? 'key' : 'string' });
      i += len;
    } else if (/[-\d]/.test(c)) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(line);
      if (m) out.push({ from: i, to: i + m[0].length, kind: 'number' });
      i += m ? m[0].length : 1;
    } else if (/[tfn]/.test(c)) {
      WORD.lastIndex = i;
      const m = WORD.exec(line);
      if (m) out.push({ from: i, to: i + m[0].length, kind: 'number' });
      i += m ? m[0].length : 1;
    } else i++;
  }
  return out;
}

const marks: Record<Kind, Decoration> = {
  comment: Decoration.mark({ class: 'cm-t-comment' }),
  table: Decoration.mark({ class: 'cm-t-table' }),
  key: Decoration.mark({ class: 'cm-t-key' }),
  string: Decoration.mark({ class: 'cm-t-string' }),
  number: Decoration.mark({ class: 'cm-t-number' }),
};

function build(view: EditorView, mode: EditorMode): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  const seen = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      if (!seen.has(line.number)) {
        seen.add(line.number);
        const pieces = mode === 'toml' ? tomlPieces(line.text) : jsonPieces(line.text);
        for (const p of pieces) b.add(line.from + p.from, line.from + p.to, marks[p.kind]);
      }
      pos = line.to + 1;
    }
  }
  return b.finish();
}

/** Only the lines in view are cut into pieces, so a 1 MiB file types as fast as a short one. */
export function highlighter(mode: EditorMode) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view, mode);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) this.decorations = build(u.view, mode);
      }
    },
    { decorations: (v) => v.decorations },
  );
}
