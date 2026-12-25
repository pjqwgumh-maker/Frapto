// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { useUnsavedWork } from '../../app/shell/QuitGuard';
import i18n from '../../i18n';
import { ConfigStoreProvider } from '../config/configStore';
import { EditorStoreProvider } from '../routes/editorStore';
import { mkKey, okProbe } from '../keys/testkit';
import { ProvidersScreen } from './ProvidersScreen';
import { ProviderStoreProvider } from './providerStore';
import { mkProvider } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

/** The gate swaps the whole screen for a notice and back; the stores above it stay. */
const GateCtx = createContext(false);
function Routed() {
  const swapped = useContext(GateCtx);
  return swapped ? <p>gate notice</p> : <ProvidersScreen />;
}
function Unsaved() {
  return <output data-testid="unsaved">{String(useUnsavedWork())}</output>;
}

function setup() {
  const client = {
    listProviders: vi.fn(async () => ({ providers: [mkProvider('groq')], etag: '"e1"' })),
    getProvider: vi.fn(),
    createProvider: vi.fn(),
    putProvider: vi.fn(),
    deleteProvider: vi.fn(),
    testProvider: vi.fn(async () => okProbe),
    listKeys: vi.fn(async () => ({ keys: [mkKey('groq-main')] })),
    healthDeep: vi.fn(async () => ({ providers: [], routes: [] })),
  };
  const api: ConnectionApi = {
    state: online,
    client: client as unknown as AdminClient,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
  };
  const router = createMemoryRouter(
    [
      { path: '/providers', element: <Routed /> },
      { path: '/keys', element: <p>keys page</p> },
    ],
    { initialEntries: ['/providers'] },
  );
  let swap: (v: boolean) => void = () => undefined;
  function Harness({ children }: { children: ReactNode }) {
    const [swapped, setSwapped] = useState(false);
    swap = setSwapped;
    return <GateCtx.Provider value={swapped}>{children}</GateCtx.Provider>;
  }
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectionContext.Provider value={api}>
        <EditorStoreProvider>
          <ConfigStoreProvider>
            <ProviderStoreProvider>
              <Harness>
                <RouterProvider router={router} />
              </Harness>
              <Unsaved />
            </ProviderStoreProvider>
          </ConfigStoreProvider>
        </EditorStoreProvider>
      </ConnectionContext.Provider>
    </QueryClientProvider>,
  );
  return { router, swap: (v: boolean) => act(() => swap(v)) };
}

async function openAdd(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
  return screen.getByLabelText('Name', { exact: true });
}

describe('provider form draft', () => {
  it('survives the connection gate swapping the screen out and back', async () => {
    const user = userEvent.setup();
    const s = setup();
    await user.type(await openAdd(user), 'draft-one');
    s.swap(true);
    expect(screen.getByText('gate notice')).toBeInTheDocument();
    s.swap(false);
    expect(await screen.findByLabelText('Name', { exact: true })).toHaveValue('draft-one');
  });

  it('asks before another screen is opened, and keeps the form on "Keep editing"', async () => {
    const user = userEvent.setup();
    const s = setup();
    await user.type(await openAdd(user), 'draft-one');
    await act(() => s.router.navigate('/keys'));
    const dlg = await screen.findByRole('dialog', { name: 'Leave without saving this provider?' });
    expect(s.router.state.location.pathname).toBe('/providers');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(dlg).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name', { exact: true })).toHaveValue('draft-one');
  });

  it('"Discard and leave" goes on and drops the draft', async () => {
    const user = userEvent.setup();
    const s = setup();
    await user.type(await openAdd(user), 'draft-one');
    await act(() => s.router.navigate('/keys'));
    await user.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    await waitFor(() => expect(s.router.state.location.pathname).toBe('/keys'));
    await act(() => s.router.navigate('/providers'));
    expect(await screen.findByRole('button', { name: 'Add a provider' })).toBeInTheDocument();
    expect(screen.getByTestId('unsaved')).toHaveTextContent('false');
  });

  it('does not ask when nothing was typed', async () => {
    const user = userEvent.setup();
    const s = setup();
    await openAdd(user);
    await act(() => s.router.navigate('/keys'));
    await waitFor(() => expect(s.router.state.location.pathname).toBe('/keys'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('"Back to providers" with typed text asks too', async () => {
    const user = userEvent.setup();
    setup();
    await user.type(await openAdd(user), 'draft-one');
    await user.click(screen.getByRole('button', { name: 'Back to providers' }));
    await screen.findByRole('dialog', { name: 'Leave without saving this provider?' });
    await user.click(screen.getByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByRole('button', { name: 'Add a provider' })).toBeInTheDocument();
  });

  it('counts as unsaved work for the quit and reload guard', async () => {
    const user = userEvent.setup();
    setup();
    expect(screen.getByTestId('unsaved')).toHaveTextContent('false');
    await user.type(await openAdd(user), 'x');
    expect(screen.getByTestId('unsaved')).toHaveTextContent('true');
  });
});
