// SPDX-License-Identifier: Apache-2.0
import { EditorView } from '@codemirror/view';

/**
 * The editor's look, made of the app's CSS variables (they inherit into the
 * shadow root the editor lives in, and follow the light / dark switch). Brass
 * is only the focus ring. Syntax colours are the other tokens, mixed toward
 * ink where a bare token would not reach 4.5:1 on Panel in both themes.
 */
export const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--ink)',
    backgroundColor: 'var(--panel)',
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
  },
  '&.cm-focused': {
    outline: 'var(--focus-width) solid var(--brass)',
    outlineOffset: '-2px',
  },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '.cm-content': {
    caretColor: 'var(--ink)',
    padding: '10px 0',
  },
  '.cm-line': { padding: '0 14px 0 10px' },
  '.cm-cursor': { borderLeftColor: 'var(--ink)', borderLeftWidth: '2px' },
  '.cm-gutters': {
    backgroundColor: 'var(--panel)',
    color: 'var(--ink-muted)',
    borderRight: '1px solid var(--line)',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 12px', minWidth: '3ch' },
  '.cm-problems': { width: '18px' },
  '.cm-problems .cm-gutterElement': { padding: '0', textAlign: 'center' },
  '.cm-mark-error': { color: 'var(--lamp-red)', fontWeight: '700' },
  '.cm-mark-warning': { color: 'var(--cord-blue)', fontWeight: '700' },
  '.cm-line.cm-problem-error': {
    backgroundImage:
      'linear-gradient(color-mix(in srgb, var(--lamp-red) 9%, transparent), color-mix(in srgb, var(--lamp-red) 9%, transparent))',
  },
  '.cm-line.cm-problem-warning': {
    backgroundImage:
      'linear-gradient(color-mix(in srgb, var(--cord-blue) 8%, transparent), color-mix(in srgb, var(--cord-blue) 8%, transparent))',
  },
  '.cm-t-comment': { color: 'var(--ink-muted)', fontStyle: 'italic' },
  '.cm-t-table': {
    color: 'color-mix(in srgb, var(--cord-blue) 85%, var(--ink))',
    fontWeight: '700',
  },
  '.cm-t-key': { color: 'var(--ink)', fontWeight: '600' },
  '.cm-t-string': { color: 'color-mix(in srgb, var(--lamp-green) 70%, var(--ink))' },
  '.cm-t-number': { color: 'color-mix(in srgb, var(--lamp-red) 60%, var(--ink))' },
});
