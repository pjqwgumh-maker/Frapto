// SPDX-License-Identifier: Apache-2.0
import { EditorView } from '@codemirror/view';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Editor, type EditorHandle } from './Editor';

// jsdom has no layout: CodeMirror measures with these.
beforeAll(() => {
  document.execCommand = () => false;
  const rect = {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  };
  Range.prototype.getBoundingClientRect = () => rect as DOMRect;
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: [][Symbol.iterator],
    }) as unknown as DOMRectList;
});

function Harness(p: { initial?: string; onChange?: (t: string) => void; readOnly?: boolean }) {
  const [v, setV] = useState(p.initial ?? 'version = 1\n');
  return (
    <>
      <button>before</button>
      <Editor
        value={v}
        mode="toml"
        label="Config file"
        readOnly={p.readOnly ?? false}
        onChange={(t) => {
          setV(t);
          p.onChange?.(t);
        }}
      />
      <button>after</button>
    </>
  );
}
// The editor lives in a shadow root (that is how its styles get past the CSP): look inside it.
const root = () =>
  (document.querySelector('.cfg-cm') as HTMLElement).shadowRoot as unknown as HTMLElement;
const textbox = (name = 'Config file') => within(root()).getByRole('textbox', { name });
// document.activeElement is the shadow host; the focused element is inside.
const focused = () => (root().getRootNode() as unknown as ShadowRoot).activeElement;
const view = () => EditorView.findFromDOM(root().querySelector('.cm-editor') as HTMLElement)!;

describe('Editor', () => {
  it('exposes an accessible name', () => {
    render(<Harness />);
    expect(textbox()).toBeInTheDocument();
  });

  it('shows the text and cuts it into coloured pieces', () => {
    render(<Harness initial={'# c\nid = "x"\n'} />);
    expect(root().querySelector('.cm-t-comment')?.textContent).toBe('# c');
    expect(root().querySelector('.cm-t-key')?.textContent).toBe('id');
    expect(root().querySelector('.cm-t-string')?.textContent).toBe('"x"');
  });

  it('is operable by keyboard and does not trap Tab (Esc then Tab leaves the editor)', () => {
    render(<Harness />);
    const box = textbox();
    box.focus();
    expect(focused()).toBe(box);
    // Tab and Esc are left to the browser: neither is handled, so focus moves on. (jsdom cannot
    // walk the tab order through a shadow root; the Playwright test does that in a real browser.)
    for (const key of ['Escape', 'Tab']) {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      box.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(view().state.doc.toString()).toBe('version = 1\n');
  });

  it('reports typing, and the text it reports is the whole document', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    view().dispatch({ changes: { from: 0, insert: '# a\n' }, userEvent: 'input.type' });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('# a\nversion = 1\n'));
  });

  it('follows a new value from outside', async () => {
    const { rerender } = render(
      <Editor value="a = 1" mode="toml" label="x" onChange={() => undefined} />,
    );
    rerender(<Editor value="b = 2" mode="toml" label="x" onChange={() => undefined} />);
    await waitFor(() => expect(view().state.doc.toString()).toBe('b = 2'));
  });

  it('undoes and redoes with the keyboard', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const box = textbox();
    box.focus();
    view().dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(view().state.doc.toString()).toBe('version = 1\n'));
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    await waitFor(() => expect(view().state.doc.toString()).toBe('xversion = 1\n'));
  });

  it('leaves undo and redo alone while an IME composition is going on', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const box = textbox();
    box.focus();
    view().dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const press = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      box.dispatchEvent(e);
      return e;
    };
    const during = press({ key: 'z', ctrlKey: true, isComposing: true });
    expect(during.defaultPrevented).toBe(false);
    expect(view().state.doc.toString()).toBe('xversion = 1\n');
    const redoDuring = press({ key: 'y', ctrlKey: true, isComposing: true });
    expect(redoDuring.defaultPrevented).toBe(false);
    // Outside a composition the same key does undo.
    press({ key: 'z', ctrlKey: true });
    await waitFor(() => expect(view().state.doc.toString()).toBe('version = 1\n'));
  });

  it('answers the browser menu undo (beforeinput historyUndo) with its own undo', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const box = textbox();
    box.focus();
    view().dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const e = new InputEvent('beforeinput', {
      inputType: 'historyUndo',
      bubbles: true,
      cancelable: true,
    });
    box.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await waitFor(() => expect(view().state.doc.toString()).toBe('version = 1\n'));
  });

  it('marks the lines it is told to, with a shape and a class', async () => {
    const { rerender } = render(
      <Editor value={'a = 1\nb = 2\n'} mode="toml" label="x" onChange={() => undefined} />,
    );
    rerender(
      <Editor
        value={'a = 1\nb = 2\n'}
        mode="toml"
        label="x"
        marks={[{ line: 2, severity: 'error' }]}
        onChange={() => undefined}
      />,
    );
    await waitFor(() => expect(root().querySelector('.cm-problem-error')).not.toBeNull());
    expect(root().querySelector('.cm-mark-error')?.textContent).toBe('\u00d7');
  });

  it('is read-only when asked and says so', () => {
    render(<Harness readOnly />);
    expect(textbox()).toHaveAttribute('aria-readonly', 'true');
  });

  it('goToLine moves the cursor and focuses the editor', async () => {
    const ref: { current: EditorHandle | null } = { current: null };
    render(
      <Editor
        ref={(h) => {
          ref.current = h;
        }}
        value={'a\nb\nc\n'}
        mode="toml"
        label="x"
        onChange={() => undefined}
      />,
    );
    ref.current?.goToLine(3);
    expect(view().state.selection.main.head).toBe(4);
    expect(focused()).toBe(textbox('x'));
  });

  // CodeMirror draws only the lines near the viewport, so the browser's own Ctrl+End,
  // Ctrl+Home and Ctrl+A stop at the last drawn line. The editor answers them itself.
  describe('document-wide keys', () => {
    const long = Array.from({ length: 300 }, (_, i) => `key${i} = ${i}`).join('\n') + '\n';
    const press = (init: KeyboardEventInit) =>
      textbox().dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
      );

    it.each([
      ['Ctrl+End', { key: 'End', ctrlKey: true }],
      ['Cmd+ArrowDown', { key: 'ArrowDown', metaKey: true }],
    ])('%s puts the cursor at the very end of the text', (_n, init) => {
      render(<Harness initial={long} />);
      press(init);
      expect(view().state.selection.main.head).toBe(long.length);
    });

    it.each([
      ['Ctrl+Home', { key: 'Home', ctrlKey: true }],
      ['Cmd+ArrowUp', { key: 'ArrowUp', metaKey: true }],
    ])('%s puts the cursor at the very start of the text', (_n, init) => {
      render(<Harness initial={long} />);
      view().dispatch({ selection: { anchor: long.length } });
      press(init);
      expect(view().state.selection.main.head).toBe(0);
    });

    it('Shift extends the selection to the end; Ctrl+A selects the whole text', () => {
      render(<Harness initial={long} />);
      view().dispatch({ selection: { anchor: 10 } });
      press({ key: 'End', ctrlKey: true, shiftKey: true });
      expect(view().state.selection.main.anchor).toBe(10);
      expect(view().state.selection.main.head).toBe(long.length);
      view().dispatch({ selection: { anchor: 5 } });
      press({ key: 'a', ctrlKey: true });
      expect(view().state.selection.main.from).toBe(0);
      expect(view().state.selection.main.to).toBe(long.length);
    });

    it('leaves the keys to an IME that is composing', () => {
      render(<Harness initial={long} />);
      view().dispatch({ selection: { anchor: 5 } });
      press({ key: 'End', ctrlKey: true, isComposing: true });
      expect(view().state.selection.main.head).toBe(5);
    });
  });
});
