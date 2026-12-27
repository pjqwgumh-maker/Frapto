// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ProvidersScreen } from './ProvidersScreen';
import { apiError, mkProvider, renderProviders, res } from './testkit';
import { AdminApiError, NetworkError } from '@frapto/api-client';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const row = (id: string) => screen.getByRole('listitem', { name: id });

const health = (status: string) => ({
  providers: [{ id: 'groq', type: 'openai-compat', category: 'chat', status, keys: [] }],
  routes: [],
});

describe('ProvidersScreen', () => {
  it('empty state offers the first provider', async () => {
    renderProviders(<ProvidersScreen />, { providers: [] });
    expect(await screen.findByText('No providers yet')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add your first provider' }));
    expect(screen.getByRole('heading', { name: 'Add a provider' })).toBeInTheDocument();
  });

  it('empty state has exactly one primary action', async () => {
    const { container } = renderProviders(<ProvidersScreen />, { providers: [] });
    await screen.findByText('No providers yet');
    const primary = container.querySelectorAll('button[data-variant="primary"]');
    expect(primary).toHaveLength(1);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(primary[0]).toHaveAccessibleName('Add your first provider');
  });

  it('status lamp comes from healthDeep and has a label', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq'), mkProvider('quiet')],
      health: health('degraded'),
    });
    await screen.findByText('groq');
    await waitFor(() =>
      expect(within(row('groq')).getByText('Partly failing')).toBeInTheDocument(),
    );
    // a provider health does not know yet is not shown as healthy
    expect(within(row('quiet')).getByText('Not checked yet')).toBeInTheDocument();
  });

  it('read-only rows for search/image/video types link to the settings editor', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [
        mkProvider('tav', {
          type: 'tavily',
          category: 'search',
          keys: ['env:TAVILY'],
        }),
        mkProvider('groq'),
      ],
    });
    await screen.findByText('tav');
    const link = within(row('tav')).getByRole('link', { name: 'Edit tav in the settings editor' });
    expect(link).toHaveAttribute('href', '#/settings');
    expect(within(row('tav')).queryByRole('button', { name: 'Edit tav' })).not.toBeInTheDocument();
    expect(within(row('groq')).getByRole('button', { name: 'Edit groq' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Search' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Chat' })).toBeInTheDocument();
  });

  it('checks the connection of one provider from its row', async () => {
    const h = renderProviders(<ProvidersScreen />, { providers: [mkProvider('groq')] });
    await screen.findByText('groq');
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Check the connection of groq' }));
    expect(await within(row('groq')).findByText('Reachable')).toBeInTheDocument();
    expect(h.client.testProvider).toHaveBeenCalledWith('groq');
  });

  it('delete in_use lists routes and aliases', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi.fn(async () => {
          throw new AdminApiError({
            status: 409,
            type: 'in_use',
            message: 'used',
            references: { routes: ['fast', 'slow'], aliases: ['smart'] },
          });
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    expect(await screen.findByText('Routes: fast, slow')).toBeInTheDocument();
    expect(screen.getByText('Aliases: smart')).toBeInTheDocument();
    expect(screen.getByText('Still used by other settings')).toBeInTheDocument();
  });

  it('deletes with the list etag and refreshes', async () => {
    const h = renderProviders(<ProvidersScreen />, { providers: [mkProvider('groq')] });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    await waitFor(() => expect(h.client.deleteProvider).toHaveBeenCalledWith('groq', '"e1"'));
  });

  it('412 opens the conflict dialog with both versions', async () => {
    const h = renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq', { base_url: 'https://old.example' })],
      client: {
        putProvider: vi.fn(async () => {
          throw apiError(412, 'precondition_failed');
        }),
        getProvider: vi.fn(async (id: string) =>
          res(mkProvider(id, { base_url: 'https://theirs.example' }), '"e9"'),
        ),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Edit groq' }));
    const addr = screen.getByLabelText(/Address/);
    await u.clear(addr);
    await u.type(addr, 'https://mine.example');
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    const dialog = await screen.findByRole('dialog', { name: /config changed/ });
    expect(within(dialog).getByText('https://theirs.example')).toBeInTheDocument();
    expect(within(dialog).getByText('https://mine.example')).toBeInTheDocument();
    // keeping mine saves again against the server's newest etag
    h.client.putProvider.mockImplementationOnce(async (id: string, r: never) =>
      res(mkProvider(id, r), '"e10"'),
    );
    await u.click(within(dialog).getByRole('button', { name: 'Save my change again' }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalledTimes(2));
    expect(h.client.putProvider.mock.calls[1]?.[2]).toBe('"e9"');
  });

  it('412: taking theirs fills the form with the server version and writes nothing', async () => {
    const h = renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq', { base_url: 'https://old.example' })],
      client: {
        putProvider: vi.fn(async () => {
          throw apiError(412, 'precondition_failed');
        }),
        getProvider: vi.fn(async (id: string) =>
          res(mkProvider(id, { base_url: 'https://theirs.example' }), '"e9"'),
        ),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Edit groq' }));
    const addr = screen.getByLabelText(/Address/);
    await u.clear(addr);
    await u.type(addr, 'https://mine.example');
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    const dialog = await screen.findByRole('dialog', { name: /config changed/ });
    await u.click(within(dialog).getByRole('button', { name: 'Use the server version' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByLabelText(/Address/)).toHaveValue('https://theirs.example');
    expect(h.client.putProvider).toHaveBeenCalledTimes(1);
  });

  it('lists twelve providers in one go', async () => {
    const many = Array.from({ length: 12 }, (_, i) => mkProvider(`provider-${i}`));
    renderProviders(<ProvidersScreen />, { providers: many });
    await screen.findByText('provider-11');
    expect(document.querySelectorAll('.providers-row')).toHaveLength(12);
  });

  it('freezes changes while the connection is lost', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      state: {
        kind: 'lost',
        since: 0,
        lastGood: { baseUrl: 'http://127.0.0.1:4141', token: {} as never },
      },
    });
    await screen.findByText('groq');
    expect(screen.getByRole('button', { name: 'Add a provider' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete groq' })).toBeDisabled();
  });
});

const del = (name = 'Delete groq') => screen.getByRole('button', { name });

describe('ProvidersScreen delete outcomes', () => {
  it('412 on delete re-reads the list and offers the conflict choice', async () => {
    const h = renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi
          .fn()
          .mockRejectedValueOnce(apiError(412, 'precondition_failed'))
          .mockResolvedValueOnce(undefined),
        getProvider: vi.fn(async (id: string) =>
          res(mkProvider(id, { base_url: 'https://changed.example/v1' }), '"e9"'),
        ),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    const dialog = await screen.findByRole('dialog', { name: /config changed/ });
    expect(within(dialog).getByText('https://changed.example/v1')).toBeInTheDocument();
    expect(within(dialog).getByText('Delete this provider')).toBeInTheDocument();
    expect(h.client.listProviders.mock.calls.length).toBeGreaterThan(1); // the list was read again
    await u.click(within(dialog).getByRole('button', { name: 'Delete anyway' }));
    await waitFor(() => expect(h.client.deleteProvider).toHaveBeenCalledTimes(2));
    expect(h.client.deleteProvider.mock.calls[1]).toEqual(['groq', '"e9"']);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('412 on delete: keeping the provider writes nothing', async () => {
    const h = renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi.fn(async () => {
          throw apiError(412, 'precondition_failed');
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    const dialog = await screen.findByRole('dialog', { name: /config changed/ });
    await u.click(within(dialog).getByRole('button', { name: 'Keep the provider' }));
    expect(h.client.deleteProvider).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('412 on delete when the provider is already gone says so', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi.fn(async () => {
          throw apiError(412, 'precondition_failed');
        }),
        getProvider: vi.fn(async () => {
          throw apiError(404, 'not_found');
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    expect(await screen.findByText(/was already removed/)).toBeInTheDocument();
  });

  it.each([
    ['504', apiError(504, 'gateway_timeout')],
    ['a lost answer', new NetworkError('network error')],
  ])('%s on delete is an unknown outcome and reads the list again', async (_n, err) => {
    const h = renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi.fn(async () => {
          throw err;
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    expect(await screen.findByText(/may or may not have happened/)).toBeInTheDocument();
    expect(screen.queryByText('The change was not made')).not.toBeInTheDocument();
    expect(h.client.listProviders.mock.calls.length).toBeGreaterThan(1);
  });

  it('after in_use the delete button is off until the dialog is opened again', async () => {
    renderProviders(<ProvidersScreen />, {
      providers: [mkProvider('groq')],
      client: {
        deleteProvider: vi.fn(async () => {
          throw new AdminApiError({
            status: 409,
            type: 'in_use',
            message: 'used',
            references: { routes: ['fast'] },
          });
        }),
      },
    });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Delete provider' }));
    await screen.findByText('Routes: fast');
    expect(screen.getByRole('button', { name: 'Delete provider' })).toBeDisabled();
    await u.click(screen.getByRole('button', { name: 'Keep provider' }));
    await u.click(del());
    expect(screen.getByRole('button', { name: 'Delete provider' })).toBeEnabled();
  });

  it('returns focus to the row button when the delete dialog is closed', async () => {
    renderProviders(<ProvidersScreen />, { providers: [mkProvider('groq')] });
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Delete groq' }));
    await u.click(screen.getByRole('button', { name: 'Keep provider' }));
    await waitFor(() => expect(del()).toHaveFocus());
  });

  it('says the config file is the problem when the relay answers 422 invalid_config', async () => {
    renderProviders(<ProvidersScreen />, {
      client: {
        listProviders: vi.fn(async () => Promise.reject(apiError(422, 'invalid_config'))),
      },
    });
    expect(await screen.findByText("Relay's config file has a problem")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(screen.queryByText('The providers could not be read')).toBeNull();
  });
});
