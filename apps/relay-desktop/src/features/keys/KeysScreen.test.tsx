// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { KeysScreen } from './KeysScreen';
import { apiError, mkKey, okProbe, renderKeys, type Key } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const lost = {
  kind: 'lost' as const,
  since: 0,
  lastGood: { baseUrl: 'http://127.0.0.1:4141', token: {} as never },
};

const row = (name: string) => screen.getByRole('listitem', { name });

describe('KeysScreen', () => {
  it('invites the first key when there are none', async () => {
    renderKeys(<KeysScreen />, { keys: [] });
    expect(await screen.findByText('No keys yet')).toBeInTheDocument();
    // one invitation, not two
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add a key' }));
    expect(screen.getByRole('dialog', { name: 'Add a key' })).toBeInTheDocument();
  });

  it('shows masked as …abcd and **** for short values', async () => {
    renderKeys(<KeysScreen />, {
      keys: [mkKey('groq-main', { masked: '…abcd' }), mkKey('tiny', { masked: '****' })],
    });
    await screen.findByText('groq-main');
    expect(within(row('groq-main')).getByText('…abcd')).toBeInTheDocument();
    expect(within(row('tiny')).getByText('****')).toBeInTheDocument();
  });

  it('says unresolved when there is no masked value', async () => {
    renderKeys(<KeysScreen />, {
      keys: [mkKey('gone', { masked: undefined, available: false })],
    });
    await screen.findByText('gone');
    expect(within(row('gone')).getByText('Unresolved')).toBeInTheDocument();
    expect(within(row('gone')).getByText('Key not found')).toBeInTheDocument();
  });

  it('shows where each key lives and who uses it', async () => {
    renderKeys(<KeysScreen />, {
      keys: [
        mkKey('f', { backend: 'file' }),
        mkKey('o', { orphan: true, providers: [] }),
        mkKey('two', {
          providers: [
            { provider: 'groq', state: 'ok' },
            { provider: 'gemini', state: 'cooling' },
          ],
        }),
      ],
    });
    await screen.findByText('two');
    expect(within(row('f')).getByText('Stored in a file')).toBeInTheDocument();
    expect(within(row('o')).getByText('No provider uses this key.')).toBeInTheDocument();
    expect(within(row('two')).getByText('groq')).toBeInTheDocument();
    expect(within(row('two')).getByText('gemini')).toBeInTheDocument();
  });

  it('does not offer delete for env: and file: keys', async () => {
    renderKeys(<KeysScreen />, {
      keys: [
        mkKey('own'),
        mkKey('FROM_ENV', { scheme: 'env', ref: 'env:FROM_ENV', backend: undefined }),
        mkKey('token.txt', { scheme: 'file', ref: 'file:token.txt', backend: undefined }),
      ],
    });
    await screen.findByText('own');
    expect(within(row('own')).getByRole('button', { name: 'Delete key own' })).toBeInTheDocument();
    for (const n of ['FROM_ENV', 'token.txt']) {
      expect(within(row(n)).queryByRole('button', { name: /^Delete key/ })).toBeNull();
      expect(within(row(n)).getByText(/Relay did not store this key/)).toBeInTheDocument();
    }
  });

  it('disable then enable calls the endpoints and refreshes the lamp', async () => {
    let disabled = false;
    const h = renderKeys(<KeysScreen />, {
      client: {
        listKeys: vi.fn(async () => ({ keys: [mkKey('groq-main', { disabled })] })),
        disableKey: vi.fn(async () => {
          disabled = true;
          return mkKey('groq-main', { disabled });
        }),
        enableKey: vi.fn(async () => {
          disabled = false;
          return mkKey('groq-main', { disabled });
        }),
      },
    });
    const u = userEvent.setup();
    await screen.findByText('groq-main');
    expect(within(row('groq-main')).getByText('Healthy')).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Disable key groq-main' }));
    await waitFor(() =>
      expect(within(row('groq-main')).getByText('Turned off')).toBeInTheDocument(),
    );
    expect(h.client.disableKey).toHaveBeenCalledWith(expect.stringMatching(/^key_/));
    await u.click(screen.getByRole('button', { name: 'Enable key groq-main' }));
    await waitFor(() => expect(within(row('groq-main')).getByText('Healthy')).toBeInTheDocument());
    expect(h.client.enableKey).toHaveBeenCalledTimes(1);
  });

  it('test result shows class label and shape', async () => {
    renderKeys(<KeysScreen />, {
      keys: [mkKey('a'), mkKey('b')],
      client: {
        testKey: vi.fn(async (id: string) =>
          id.includes('a')
            ? {
                ...okProbe,
                ok: false,
                class: 'rate_limited',
                keys: [{ ok: false, class: 'rate_limited' }],
              }
            : okProbe,
        ),
      },
    });
    const u = userEvent.setup();
    await screen.findByText('a');
    await u.click(screen.getByRole('button', { name: 'Check connection for a' }));
    const status = await within(row('a')).findByRole('status');
    expect(within(status).getByText('Rate limited')).toBeInTheDocument();
    expect(status.querySelector('[data-shape="half"]')).not.toBeNull();
    await u.click(screen.getByRole('button', { name: 'Check connection for b' }));
    const ok = await within(row('b')).findByRole('status');
    expect(within(ok).getByText('Reachable')).toBeInTheDocument();
    expect(ok.querySelector('[data-shape="solid"]')).not.toBeNull();
    expect(within(ok).getByText('Models: 24')).toBeInTheDocument();
  });

  it('says a resolve-only check sent nothing upstream', async () => {
    renderKeys(<KeysScreen />, {
      keys: [mkKey('a')],
      client: {
        testKey: vi.fn(async () => ({ ...okProbe, kind: 'resolve_only' as const, models: 0 })),
      },
    });
    await screen.findByText('a');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Check connection for a' }));
    expect(
      await screen.findByText('Key found. Nothing was sent to the provider.'),
    ).toBeInTheDocument();
  });

  it('in_use delete shows which providers use the key', async () => {
    const inUse = Object.assign(apiError(409, 'in_use', 'the key is used by providers'), {
      references: { providers: ['groq', 'gemini'] },
    });
    renderKeys(<KeysScreen />, {
      keys: [mkKey('groq-main')],
      client: { deleteKey: vi.fn(async () => Promise.reject(inUse)) },
    });
    const u = userEvent.setup();
    await screen.findByText('groq-main');
    await u.click(screen.getByRole('button', { name: 'Delete key groq-main' }));
    const dlg = screen.getByRole('dialog');
    await u.click(within(dlg).getByRole('button', { name: 'Delete key' }));
    const alert = await within(dlg).findByRole('alert');
    expect(alert).toHaveTextContent('Still used by: groq, gemini');
  });

  it('deletes after confirming and refreshes the list', async () => {
    let keys: Key[] = [mkKey('groq-main')];
    const h = renderKeys(<KeysScreen />, {
      client: {
        listKeys: vi.fn(async () => ({ keys })),
        deleteKey: vi.fn(async () => {
          keys = [];
        }),
      },
    });
    const u = userEvent.setup();
    await screen.findByText('groq-main');
    await u.click(screen.getByRole('button', { name: 'Delete key groq-main' }));
    await u.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete key' }));
    await screen.findByText('No keys yet');
    expect(h.client.deleteKey).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    // the row and its button are gone: focus lands on the screen intro, not on <body>
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveClass('keys-head__intro');
  });

  it('keeps focus on the screen after the first key is saved from the empty state', async () => {
    let keys: Key[] = [];
    renderKeys(<KeysScreen />, {
      client: {
        listKeys: vi.fn(async () => ({ keys })),
        createKey: vi.fn(async (i: { name: string }) => {
          keys = [mkKey(i.name)];
          return keys[0];
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Add a key' }));
    await u.type(screen.getByLabelText('Name', { selector: 'input' }), 'groq');
    await u.type(screen.getByLabelText('Key value'), 'sk-x');
    await u.click(screen.getByRole('button', { name: 'Save key and check connection' }));
    await u.click(await screen.findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toHaveClass('keys-head__intro'));
  });

  it('shows a sentence, not an empty message, when a row action gets no answer', async () => {
    renderKeys(<KeysScreen />, {
      keys: [mkKey('a')],
      client: { disableKey: vi.fn(async () => Promise.reject(new Error('socket hang up'))) },
    });
    const u = userEvent.setup();
    await screen.findByText('a');
    await u.click(screen.getByRole('button', { name: 'Disable key a' }));
    const alert = await within(row('a')).findByRole('alert');
    expect(alert).toHaveTextContent('Relay did not answer. Check that it is running.');
    expect(alert).not.toHaveTextContent('socket hang up');
  });

  it('disables mutating actions while the connection is lost', async () => {
    renderKeys(<KeysScreen />, { keys: [mkKey('a')], state: lost });
    await screen.findByText('a');
    for (const name of ['Check connection for a', 'Disable key a', 'Delete key a', 'Add a key']) {
      expect(screen.getAllByRole('button', { name })[0]).toBeDisabled();
    }
  });

  it('offers to read again when the list cannot be read', async () => {
    renderKeys(<KeysScreen />, {
      client: { listKeys: vi.fn(async () => Promise.reject(new Error('boom'))) },
    });
    expect(await screen.findByText('The keys could not be read')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Read again' })).toBeInTheDocument();
  });

  it('says the config file is the problem when the relay answers 422 invalid_config', async () => {
    renderKeys(<KeysScreen />, {
      client: { listKeys: vi.fn(async () => Promise.reject(apiError(422, 'invalid_config'))) },
    });
    expect(await screen.findByText("Relay's config file has a problem")).toBeInTheDocument();
    expect(screen.getByText(/last good settings/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(screen.queryByText('The keys could not be read')).toBeNull();
  });
});
