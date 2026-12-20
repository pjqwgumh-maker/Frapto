// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ProvidersScreen } from './ProvidersScreen';
import { apiError, mkProvider, renderProviders, res } from './testkit';
import { AdminApiError } from '@frapto/api-client';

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
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add a provider' }));
    expect(screen.getByRole('heading', { name: 'Add a provider' })).toBeInTheDocument();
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
