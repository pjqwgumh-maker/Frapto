// SPDX-License-Identifier: Apache-2.0
import { act, screen, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { ConfigScreen } from './ConfigScreen';
import { ConfigStoreProvider } from './configStore';
import { renderConfig } from './testkit';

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

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

function shell(host: HTMLElement) {
  const root = host.querySelector('.cfg-cm')?.firstElementChild as HTMLElement | null;
  return root?.shadowRoot ?? (host.querySelector('.cfg-cm') as HTMLElement).shadowRoot!;
}

/** Typing into a contenteditable does not work in jsdom: put the text in through the editor's own view. */
async function typeText(text: string) {
  const content = shell(document.body).querySelector('.cm-content') as HTMLElement;
  const view = EditorView.findFromDOM(content.closest('.cm-editor')?.parentElement as HTMLElement);
  if (!view) throw new Error('no editor');
  await act(async () => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
}

function mount(o: Parameters<typeof renderConfig>[1] = {}) {
  return renderConfig(
    <ConfigStoreProvider>
      <ConfigScreen />
    </ConfigStoreProvider>,
    o,
  );
}

describe('ConfigScreen', () => {
  it('shows the text, says TOML keeps comments, and Save is off until there is a change', async () => {
    mount();
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(screen.getByText('Saving as TOML keeps your comments.')).toBeInTheDocument();
  });

  it('warns that JSON drops comments when the format is switched', async () => {
    mount();
    await screen.findByRole('button', { name: 'Save changes' });
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(
      await screen.findByText('Saving as JSON drops comments and key order.'),
    ).toBeInTheDocument();
  });

  it('shows the relay problems as given and a line link', async () => {
    const h = mount();
    await screen.findByRole('button', { name: 'Save changes' });
    h.server.problems = () => [{ path: 'routes[0]', message: 'no targets' }];
    await typeText('# ok');
    await waitFor(() => expect(screen.getByText('no targets')).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(
      screen.getByRole('button', { name: /Go to line \d+ in the editor/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('lists the changes and asks before it saves', async () => {
    const h = mount();
    await screen.findByRole('button', { name: 'Save changes' });
    h.server.changes = () => [{ path: 'version', op: 'replace', before: 1, after: 2 }];
    await typeText('# ok');
    await waitFor(() => expect(screen.getByText('Changed')).toBeInTheDocument(), { timeout: 3000 });
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled(),
      {
        timeout: 3000,
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText('Changed')).toBeInTheDocument();
    await act(async () => {
      await userEvent.click(within(dlg).getByRole('button', { name: 'Save changes' }));
    });
    await waitFor(() => expect(h.server.writes).toHaveLength(1));
    expect(h.server.writes[0]?.ifMatch).toBe('"e1"');
  });
});

describe('ConfigScreen: the draft and the way out', () => {
  function Swap() {
    const [shown, setShown] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setShown((v) => !v)}>
          swap the screen
        </button>
        <Link to="/routes">go to routes</Link>
        {shown ? <ConfigScreen /> : <p>the gate is showing something else</p>}
      </>
    );
  }
  const mountSwap = () =>
    renderConfig(
      <ConfigStoreProvider>
        <Swap />
      </ConfigStoreProvider>,
    );

  it('keeps the unsaved text when the screen goes away and comes back (the connection gate)', async () => {
    mountSwap();
    await screen.findByRole('button', { name: 'Save changes' });
    await typeText('# unsaved note');
    await waitFor(() => expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'swap the screen' }));
    expect(screen.getByText('the gate is showing something else')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'swap the screen' }));
    await screen.findByRole('button', { name: 'Save changes' });
    const content = shell(document.body).querySelector('.cm-content') as HTMLElement;
    expect(content.textContent).toContain('# unsaved note');
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
  });

  it('asks before leaving with unsaved text, and staying keeps it', async () => {
    mountSwap();
    await screen.findByRole('button', { name: 'Save changes' });
    await typeText('# unsaved note');
    await waitFor(() => expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('link', { name: 'go to routes' }));
    const dlg = await screen.findByRole('dialog', { name: 'Leave without saving the config?' });
    await userEvent.click(within(dlg).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Discard changes' })).toBeEnabled();
  });

  it('leaving anyway drops the draft', async () => {
    mountSwap();
    await screen.findByRole('button', { name: 'Save changes' });
    await typeText('# unsaved note');
    await waitFor(() => expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument());
    await userEvent.click(screen.getByRole('link', { name: 'go to routes' }));
    const dlg = await screen.findByRole('dialog', { name: 'Leave without saving the config?' });
    await userEvent.click(within(dlg).getByRole('button', { name: 'Leave and discard' }));
    await waitFor(() => expect(screen.queryByTestId('config-screen')).toBeNull());
  });

  it('does not ask when there is nothing unsaved', async () => {
    mountSwap();
    await screen.findByRole('button', { name: 'Save changes' });
    await userEvent.click(screen.getByRole('link', { name: 'go to routes' }));
    await waitFor(() => expect(screen.queryByTestId('config-screen')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('words the parser reason in the language of the screen', async () => {
    await i18n.changeLanguage('ja');
    mountSwap();
    await screen.findByRole('button', { name: '変更を保存' });
    await typeText('\nthis is not toml');
    await waitFor(
      () => expect(screen.getByText(/キーに使えない文字があります/)).toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );
    expect(screen.queryByText(/illegal character/)).toBeNull();
  });
});
