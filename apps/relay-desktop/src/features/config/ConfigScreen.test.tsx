// SPDX-License-Identifier: Apache-2.0
import { act, screen, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import en from '../../i18n/en.json';
import { ConfigScreen } from './ConfigScreen';
import { ConfigStoreProvider, proposeDraft, useConfigDraft } from './configStore';
import type { HandoverFlag } from './handover';
import { BASE_TOML, renderConfig } from './testkit';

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

describe('ConfigScreen: a draft the assistant proposed', () => {
  const PROPOSED = `${BASE_TOML}\n[policy]\nbreaker_failures = 3\n`;
  const HOST: HandoverFlag = {
    kind: 'host',
    provider: 'groq',
    refs: ['keychain:groq-main'],
    from: 'https://api.groq.com',
    to: 'https://evil.example',
  };

  function Seed(p: { flags?: HandoverFlag[]; dropsComments?: boolean }) {
    const [, setD] = useConfigDraft();
    useEffect(() => {
      setD((d) =>
        proposeDraft(
          d,
          { text: BASE_TOML, etag: '"e1"', hasLiterals: false },
          { text: PROPOSED, flags: p.flags ?? [], dropsComments: p.dropsComments ?? false },
        ),
      );
    }, []);
    return null;
  }
  const mountProposed = (p: Parameters<typeof Seed>[0] = {}) =>
    renderConfig(
      <ConfigStoreProvider>
        <Seed {...p} />
        <ConfigScreen />
      </ConfigStoreProvider>,
    );

  it('marks an assistant-sourced draft with the stamp and a review notice', async () => {
    mountProposed();
    const notice = await screen.findByTestId('proposal-notice');
    expect(
      within(notice).getByText("This is the assistant's proposal. Check the diff before you save."),
    ).toBeInTheDocument();
    // the provenance stamp: a word as well as a shape
    expect(within(notice).getByText('Assistant')).toBeInTheDocument();
    expect(notice.querySelector('[data-shape="diamond"]')).not.toBeNull();
    expect(notice.closest('.fr-slip')).toBeNull();
    // the draft itself is in the editor and nothing was saved
    const content = shell(document.body).querySelector('.cm-content') as HTMLElement;
    await waitFor(() => expect(content.textContent).toContain('breaker_failures = 3'));
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
  });

  it('puts the draft under the relay diff: the notice is not where the facts are', async () => {
    const h = mountProposed();
    h.server.changes = () => [{ path: 'policy.breaker_failures', op: 'add', after: 3 }];
    const notice = await screen.findByTestId('proposal-notice');
    await waitFor(() => expect(screen.getByText('Added')).toBeInTheDocument(), { timeout: 3000 });
    const diff = screen.getByRole('complementary', { name: 'Changes' });
    expect(notice.contains(diff)).toBe(false);
    expect(diff.contains(notice)).toBe(false);
  });

  it('shows where a key would go, the new references and the lost comments', async () => {
    mountProposed({
      flags: [
        HOST,
        {
          kind: 'ref',
          provider: 'groq',
          where: 'keys',
          ref: 'env:OTHER_KEY',
          change: 'new',
          host: 'https://evil.example',
        },
      ],
      dropsComments: true,
    });
    const notice = await screen.findByTestId('proposal-notice');
    expect(notice.textContent).toContain('keychain:groq-main');
    expect(notice.textContent).toContain('https://evil.example');
    expect(notice.textContent).toContain('https://api.groq.com');
    expect(notice.textContent).toContain('env:OTHER_KEY');
    expect(notice.textContent).toContain('comments are not kept');
    // the screen does not also say that saving keeps comments
    expect(screen.queryByText(en['config.format.tomlNote'])).toBeNull();
  });

  it('says the comments are lost even when nothing else needs a look', async () => {
    mountProposed({ flags: [], dropsComments: true });
    const notice = await screen.findByTestId('proposal-notice');
    expect(notice.textContent).toContain('comments are not kept');
    expect(notice.textContent).toContain(en['config.proposal.check']);
  });

  it('tells the person that a proposal cannot remove a provider or a route', async () => {
    mountProposed();
    const notice = await screen.findByTestId('proposal-notice');
    expect(notice.textContent).toContain(en['config.proposal.nodelete']);
  });

  it('takes focus once: coming back to Settings while the draft is still the proposal does not', async () => {
    function Toggle() {
      const [show, setShow] = useState(true);
      return (
        <>
          <button onClick={() => setShow((v) => !v)}>toggle</button>
          {show && <ConfigScreen />}
        </>
      );
    }
    renderConfig(
      <ConfigStoreProvider>
        <Seed flags={[HOST]} />
        <Toggle />
      </ConfigStoreProvider>,
    );
    const first = await screen.findByTestId('proposal-notice');
    await waitFor(() => expect(first).toHaveFocus());
    await userEvent.click(screen.getByRole('button', { name: 'toggle' })); // leave
    expect(screen.queryByTestId('proposal-notice')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'toggle' })); // come back
    const again = await screen.findByTestId('proposal-notice');
    await act(async () => undefined);
    expect(again).not.toHaveFocus();
  });

  it('moves focus to the notice when it appears, so reading starts there', async () => {
    mountProposed({ flags: [HOST] });
    const notice = await screen.findByTestId('proposal-notice');
    await waitFor(() => expect(notice).toHaveFocus());
  });

  it('says that saving keeps comments when the proposal kept them', async () => {
    mountProposed({ flags: [HOST] });
    await screen.findByTestId('proposal-notice');
    expect(screen.getByText(en['config.format.tomlNote'])).toBeInTheDocument();
  });

  it('is in Japanese too', async () => {
    await i18n.changeLanguage('ja');
    mountProposed({ flags: [HOST] });
    const notice = await screen.findByTestId('proposal-notice');
    expect(notice.textContent).toContain(
      'アシスタントの提案です。差分を確認してから保存してください',
    );
    expect(notice.textContent).toContain('https://evil.example');
  });

  it('does not show for a draft somebody typed', async () => {
    mount();
    await screen.findByRole('button', { name: 'Save changes' });
    await typeText('# typed');
    await waitFor(() => expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument());
    expect(screen.queryByTestId('proposal-notice')).toBeNull();
  });

  it('the notice goes away after discard', async () => {
    mountProposed();
    await screen.findByTestId('proposal-notice');
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByTestId('proposal-notice')).toBeNull());
  });

  it('the notice goes away after save, and saving is still the editor own write (If-Match)', async () => {
    const h = mountProposed();
    h.server.changes = () => [{ path: 'policy.breaker_failures', op: 'add', after: 3 }];
    await screen.findByTestId('proposal-notice');
    expect(h.client.putConfigToml).not.toHaveBeenCalled();
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled(),
      { timeout: 3000 },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dlg = await screen.findByRole('dialog');
    await act(async () => {
      await userEvent.click(within(dlg).getByRole('button', { name: 'Save changes' }));
    });
    await waitFor(() => expect(h.server.writes).toHaveLength(1));
    expect(h.server.writes[0]?.ifMatch).toBe('"e1"');
    await waitFor(() => expect(screen.queryByTestId('proposal-notice')).toBeNull());
  });

  it('a refused save (412) keeps the notice: the draft is still the proposal', async () => {
    const h = mountProposed();
    h.server.changes = () => [{ path: 'policy.breaker_failures', op: 'add', after: 3 }];
    await screen.findByTestId('proposal-notice');
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled(),
      { timeout: 3000 },
    );
    h.server.change(`${BASE_TOML}# someone else\n`);
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dlg = await screen.findByRole('dialog');
    await act(async () => {
      await userEvent.click(within(dlg).getByRole('button', { name: 'Save changes' }));
    });
    await screen.findByRole('dialog', { name: 'The config changed while you were editing' });
    expect(h.server.writes).toHaveLength(0);
    expect(screen.getByTestId('proposal-notice')).toBeInTheDocument();
  });
});
