// SPDX-License-Identifier: Apache-2.0
import { createRedactor } from '@frapto/agent-core/browser';
import { Secret, type AdminClient, type ConnectionInfo, type Schemas } from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import {
  ConnectionContext,
  useIsStale,
  type ConnectionApi,
} from '../connection/useConnectionState';
import type { ConnState } from '../connection/state';
import { qk } from '../queries/keys';
import { ASSISTANT_PORT_METHODS } from '../../features/assistant/port';
import { spoken, updates } from '../../test/live';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../live/announcer';
import { ConfigStoreProvider, useConfigDraft } from '../../features/config/configStore';
import { AskAssistant } from './AskAssistant';
import { Shell } from './Shell';

const info: ConnectionInfo = { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') };

function api(state: ConnState): ConnectionApi {
  return {
    state,
    client: null,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
  };
}

function DraftProbe() {
  const [d] = useConfigDraft();
  return <output data-testid="draft">{d.toml ?? ''}</output>;
}

function MutatingButton() {
  const stale = useIsStale();
  return <button disabled={stale}>Save</button>;
}

function renderShell(
  state: ConnState,
  path = '/providers',
  client: AdminClient | null = null,
  providers: Schemas['HealthDeep']['providers'] = [
    { id: 'p', type: 't', category: 'chat', status: 'down', keys: [] },
  ],
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(qk.healthDeep, {
    status: 'ok',
    version: 'x',
    targets: {},
    keys: {},
    started_at: 'x',
    uptime_seconds: 1,
    mode: 'daemon',
    config: { etag: 'a', active_etag: 'a', in_sync: true },
    providers,
    routes: [],
    jobs: { unfinished: 0 },
    events: { subscribers: 1 },
  } satisfies Schemas['HealthDeep']);
  const conn = { ...api(state), client };
  const view = render(
    <QueryClientProvider client={qc}>
      <ConnectionContext.Provider value={conn}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Shell />}>
              <Route index element={<p>home</p>} />
              <Route path="providers" element={<MutatingButton />} />
              <Route path="routes" element={<p>routes page</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ConnectionContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, conn };
}

const online: ConnState = { kind: 'online', info, stream: { state: 'open' } };

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await i18n.changeLanguage('en');
});

describe('Shell', () => {
  it('renders all rack items with labels and lamps', () => {
    renderShell(online);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    // Keys is a link under Providers, not a rack item of its own: it has no lamp.
    const items = Array.from(nav.querySelectorAll('.app-rack__item'));
    expect(items).toHaveLength(8);
    expect(within(nav).getByRole('link', { name: 'Keys' })).toHaveAttribute('href', '/keys');
    for (const label of [
      'Dashboard',
      'Providers',
      'Routes',
      'Models',
      'Test',
      'Logs',
      'Usage',
      'Settings',
    ]) {
      expect(within(nav).getByText(label)).toBeInTheDocument();
    }
    for (const li of items) expect(li.querySelector('.fr-lamp')).not.toBeNull();
    // the providers item carries the worst provider state, as a word
    const providers = within(nav).getByText('Providers').closest('li')!;
    expect(within(providers).getByText('Unreachable')).toBeInTheDocument();
  });

  it('a provider waiting on cooling keys reads Paused in the rack, with the half lamp shape', () => {
    const key = (state: 'cooling' | 'invalid') => ({
      id: `k_${state}`,
      name: state,
      scheme: 'keychain' as const,
      state,
      failures: 1,
      disabled: false,
    });
    renderShell(online, '/providers', null, [
      { id: 'p', type: 't', category: 'chat', status: 'down', keys: [key('cooling')] },
    ]);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const item = within(nav).getByText('Providers').closest('li')!;
    expect(within(item).getByText('Paused')).toBeInTheDocument();
    expect(within(item).queryByText('Unreachable')).toBeNull();
    expect(item.querySelector('.fr-lamp__shape')?.getAttribute('data-shape')).toBeTruthy();
  });

  it('with a rejected key beside the cooling one the rack does not say Paused', () => {
    renderShell(online, '/providers', null, [
      {
        id: 'p',
        type: 't',
        category: 'chat',
        status: 'down',
        keys: [
          {
            id: 'a',
            name: 'a',
            scheme: 'keychain',
            state: 'cooling',
            failures: 1,
            disabled: false,
          },
          {
            id: 'b',
            name: 'b',
            scheme: 'keychain',
            state: 'invalid',
            failures: 1,
            disabled: false,
          },
        ],
      },
    ]);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const item = within(nav).getByText('Providers').closest('li')!;
    expect(within(item).queryByText('Paused')).toBeNull();
    expect(within(item).getByText('Unreachable')).toBeInTheDocument();
  });

  it('models and usage are frames only: disabled, not links', () => {
    renderShell(online);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).queryByRole('link', { name: /Models/ })).toBeNull();
    expect(within(nav).getByRole('button', { name: /Models/ })).toBeDisabled();
    expect(within(nav).getByRole('button', { name: /Usage/ })).toBeDisabled();
  });

  it('marks the current route with aria-current and the brass bar', async () => {
    renderShell(online, '/routes');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const current = within(nav).getByRole('link', { name: /Routes/ });
    expect(current).toHaveAttribute('aria-current', 'page');
    expect(current).toHaveAttribute('data-current', 'true');
    expect(within(nav).getByRole('link', { name: /Providers/ })).not.toHaveAttribute(
      'aria-current',
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Routes');
    await userEvent.click(within(nav).getByRole('link', { name: /Providers/ }));
    expect(within(nav).getByRole('link', { name: /Providers/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('expands the rack to show labels and collapses it again', async () => {
    renderShell(online);
    const toggle = screen.getByRole('button', { name: 'Expand the sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Collapse the sidebar' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(document.querySelector('[data-rack]')).toHaveAttribute('data-expanded', 'true');
  });

  it('shows the stale banner and disables mutating buttons when lost', () => {
    const { conn } = renderShell({ kind: 'lost', since: 1, lastGood: info });
    expect(screen.getByText('The connection to Relay was lost.')).toBeInTheDocument();
    expect(screen.getByText(/Showing what was last received/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(document.querySelector('main')).toHaveAttribute('data-stale', 'true');
    // the rack sits outside <main>; its lamps are greyed through .app[data-stale]
    expect(document.querySelector('.app')).toHaveAttribute('data-stale', 'true');
    expect(document.querySelector('[data-rack]')?.closest('.app')).toHaveAttribute(
      'data-stale',
      'true',
    );
    return userEvent.click(screen.getByRole('button', { name: 'Try again' })).then(() => {
      expect(conn.retry).toHaveBeenCalled();
    });
  });

  it('says the connection was lost once, through the one announcer, and the banner is not also a live region', () => {
    renderShell({ kind: 'lost', since: 1, lastGood: info });
    expect(spoken()).toBe('The connection to Relay was lost.');
    expect(updates()).toBe(1);
    // the banner is there to read, but it is not a second live region saying the same thing
    const banner = document.querySelector('main .fr-banner, .fr-banner');
    expect(banner).toHaveTextContent('The connection to Relay was lost.');
    expect(banner).not.toHaveAttribute('role');
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('says a reconnecting stream once, and its banner is not a second live region', () => {
    renderShell({
      kind: 'online',
      info,
      stream: { state: 'reconnecting', attempt: 1, nextInMs: 250 },
    });
    const sentence = 'Reconnecting to Relay';
    expect(spoken()).toBe(`${sentence}.`);
    expect(updates()).toBe(1);
    const banner = screen.getByText(sentence, { selector: '.fr-banner *' }).closest('.fr-banner');
    expect(banner).not.toHaveAttribute('role');
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('says nothing about the connection while it is fine', () => {
    renderShell(online);
    expect(spoken()).toBe('');
    expect(updates()).toBe(0);
  });

  it('is not stale and the button is enabled when online', () => {
    renderShell(online);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(document.querySelector('main')).not.toHaveAttribute('data-stale');
    expect(document.querySelector('.app')).not.toHaveAttribute('data-stale');
    expect(screen.queryByText('The connection to Relay was lost.')).toBeNull();
  });

  it('marks the shell stale when REST refetches fail although the stream is open', async () => {
    const failing = {
      healthDeep: vi.fn(() => Promise.reject(new Error('hang'))),
      listLogs: vi.fn(() => Promise.reject(new Error('hang'))),
    } as unknown as AdminClient;
    renderShell(online, '/providers', failing);
    await waitFor(() =>
      expect(document.querySelector('.app')).toHaveAttribute('data-stale', 'true'),
    );
    expect(document.querySelector('main')).toHaveAttribute('data-stale', 'true');
  });

  it('names each language in itself on the language button (endonyms are not translated)', () => {
    renderShell(online);
    const ja = screen.getAllByRole('button', { name: /Language: English\. Switch to 日本語/ });
    expect(ja.length).toBeGreaterThan(0);
  });

  it('moves focus into the assistant panel, closes on Escape from anywhere and restores focus', async () => {
    renderShell(online);
    const toggle = screen.getByRole('button', { name: 'Open the assistant panel' });
    await userEvent.click(toggle);
    const panel = screen.getByRole('complementary', { name: 'Assistant' });
    expect(panel).toHaveFocus();
    // Escape works with focus outside the panel too
    screen.getByRole('main').focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open the assistant panel' })).toHaveFocus();
  });

  it('the overlay assistant at 900px makes the rest inert, and only then', async () => {
    const mm = (matches: boolean) =>
      vi.fn(() => ({
        matches,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })) as unknown as typeof window.matchMedia;
    const original = window.matchMedia;
    try {
      window.matchMedia = mm(true);
      const { container } = renderShell(online);
      const kids = () =>
        Array.from(container.querySelector('.app')!.children).filter((c) => c.tagName !== 'ASIDE');
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      expect(kids().length).toBeGreaterThan(1);
      for (const c of kids()) expect(c).toHaveAttribute('inert');
      expect(screen.getByRole('complementary', { name: 'Assistant' })).not.toHaveAttribute('inert');
      await userEvent.click(screen.getByRole('button', { name: 'Close' }));
      for (const c of kids()) expect(c).not.toHaveAttribute('inert');
    } finally {
      window.matchMedia = original;
    }
    // a wide window shows the panel beside the screen: nothing is inert
    window.matchMedia = mm(false);
    try {
      const { container } = renderShell(online);
      await userEvent.click(
        screen.getAllByRole('button', { name: 'Open the assistant panel' })[1]!,
      );
      expect(container.querySelector('[inert]')).toBeNull();
    } finally {
      window.matchMedia = original;
    }
  });

  it('follows the 900px boundary while open, and leaves what was already inert alone', async () => {
    let matches = true;
    const listeners = new Set<() => void>();
    const original = window.matchMedia;
    window.matchMedia = vi.fn(() => ({
      get matches() {
        return matches;
      },
      addEventListener: (_: string, l: () => void) => listeners.add(l),
      removeEventListener: (_: string, l: () => void) => listeners.delete(l),
    })) as unknown as typeof window.matchMedia;
    try {
      const { container } = renderShell(online);
      const app = container.querySelector('.app')!;
      const kids = () => Array.from(app.children).filter((c) => c.tagName !== 'ASIDE');
      const first = kids()[0]!;
      first.setAttribute('inert', ''); // somebody else made it inert before the panel opened
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      for (const c of kids()) expect(c).toHaveAttribute('inert');
      // the window grows past 900px: the panel sits beside the screen, nothing of ours is inert
      matches = false;
      act(() => listeners.forEach((l) => l()));
      for (const c of kids().slice(1)) expect(c).not.toHaveAttribute('inert');
      expect(first).toHaveAttribute('inert');
      // and shrinks again: inert once, not stacked
      matches = true;
      act(() => listeners.forEach((l) => l()));
      for (const c of kids()) expect(c).toHaveAttribute('inert');
      await userEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(first).toHaveAttribute('inert');
      for (const c of kids().slice(1)) expect(c).not.toHaveAttribute('inert');
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = original;
    }
  });

  it('collapses the assistant panel by default and mounts the panel in the slot when opened', async () => {
    renderShell(online);
    const toggle = screen.getByRole('button', { name: 'Open the assistant panel' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('assistant-slot')).toBeNull();
    await userEvent.click(toggle);
    const slot = screen.getByTestId('assistant-slot');
    expect(within(slot).getByTestId('assistant-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close the assistant panel' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    // the panel has its own Close (it covers the toolbar button on narrow windows)
    await userEvent.click(
      within(screen.getByRole('complementary')).getByRole('button', { name: 'Close' }),
    );
    expect(screen.queryByTestId('assistant-slot')).toBeNull();
  });

  describe('with a connected assistant', () => {
    function connected() {
      const reads = Object.fromEntries(
        ASSISTANT_PORT_METHODS.map((m) => [m, vi.fn(() => Promise.resolve({}))]),
      );
      reads['healthDeep'] = vi.fn(() =>
        Promise.resolve({ status: 'ok', providers: [], routes: [], config: { in_sync: true } }),
      );
      reads['listLogs'] = vi.fn(() => Promise.resolve({ requests: [] }));
      reads['listRoutes'] = vi.fn(() =>
        Promise.resolve({
          routes: [
            { name: 'fast', category: 'chat', strategy: 'priority', targets: [] },
            { name: 'embed', category: 'embedding', strategy: 'priority', targets: [] },
          ],
          etag: 'e',
        }),
      );
      return reads as unknown as AdminClient;
    }
    function renderConnected(home: ReactNode = <p>home</p>) {
      const client = connected();
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const retry = vi.fn();
      const conn: ConnectionApi = {
        ...api({ kind: 'online', info, stream: { state: 'open' } } as ConnState),
        client,
        retry,
        assistant: {
          epoch: {},
          redactor: () => Promise.resolve(createRedactor([])),
          chatClient: client,
        },
      };
      render(
        <QueryClientProvider client={qc}>
          <ConnectionContext.Provider value={conn}>
            <ConfigStoreProvider>
              <MemoryRouter initialEntries={['/']}>
                <Routes>
                  <Route element={<Shell />}>
                    <Route index element={home} />
                    <Route path="routes" element={<p>routes page</p>} />
                    <Route path="settings" element={<DraftProbe />} />
                  </Route>
                </Routes>
              </MemoryRouter>
            </ConfigStoreProvider>
          </ConnectionContext.Provider>
        </QueryClientProvider>,
      );
      return { client, retry };
    }

    it('lists only chat routes and puts focus in the question box, then back on the opener', async () => {
      const { client } = renderConnected();
      expect(
        (client as unknown as Record<string, ReturnType<typeof vi.fn>>)['listRoutes'],
      ).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      const box = await screen.findByRole('textbox', { name: 'Your question' });
      expect(box).toHaveFocus();
      const picker = await screen.findByRole('combobox', { name: 'Route' });
      await waitFor(() =>
        expect(within(picker).getByRole('option', { name: 'fast' })).toBeInTheDocument(),
      );
      expect(within(picker).queryByRole('option', { name: 'embed' })).toBeNull();
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(screen.getByRole('button', { name: 'Open the assistant panel' })).toHaveFocus();
    });

    it('a screen\'s "ask about this" opens the panel at the review step and sends nothing', async () => {
      const { client } = renderConnected(
        <AskAssistant
          label="Ask about it"
          question="Why did it fail?"
          scope={{ kind: 'config' }}
        />,
      );
      await userEvent.click(screen.getByRole('button', { name: 'Ask about it' }));
      const review = await screen.findByRole('group', { name: 'What will be sent' });
      expect(review.textContent).toContain('Why did it fail?');
      const chat = (client as unknown as Record<string, ReturnType<typeof vi.fn>>)['chat'];
      expect(chat).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Send this' })).toBeEnabled();
    });

    it('a proposal goes to the editor draft from the panel: one read, no write, then the settings page', async () => {
      const { client } = renderConnected();
      const c = client as unknown as Record<string, ReturnType<typeof vi.fn>>;
      c['chat']!.mockImplementation(() =>
        Promise.resolve({
          status: 200,
          requestId: 'r',
          body: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Try:\n```toml\n[policy]\nbreaker_failures = 3\n```',
                },
              },
            ],
          },
        }),
      );
      c['getConfigToml'] = vi.fn(() =>
        Promise.resolve({ text: 'version = 1\n', etag: '"e1"', hasLiterals: false }),
      );
      for (const w of ['putConfigToml', 'putConfig', 'createRoute', 'deleteRoute']) c[w] = vi.fn();
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      const picker = await screen.findByRole('combobox', { name: 'Route' });
      await waitFor(() =>
        expect(within(picker).getByRole('option', { name: 'fast' })).toBeInTheDocument(),
      );
      await userEvent.selectOptions(picker, 'fast');
      await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'lower it');
      await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Send this' }));
      await userEvent.click(
        await screen.findByRole('button', { name: 'Review in the config editor' }),
      );
      await waitFor(() =>
        expect(screen.getByTestId('draft').textContent).toContain('breaker_failures = 3'),
      );
      expect(c['getConfigToml']).toHaveBeenCalledTimes(1);
      for (const w of ['putConfigToml', 'putConfig', 'createRoute', 'deleteRoute']) {
        expect(c[w]).not.toHaveBeenCalled();
      }
    });

    it('keeps the typed question and the route while the panel is closed and opened again', async () => {
      renderConnected();
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      const picker = await screen.findByRole('combobox', { name: 'Route' });
      await waitFor(() =>
        expect(within(picker).getByRole('option', { name: 'fast' })).toBeInTheDocument(),
      );
      await userEvent.selectOptions(picker, 'fast');
      await userEvent.keyboard('{Escape}');
      await userEvent.click(screen.getByRole('button', { name: 'Open the assistant panel' }));
      expect(await screen.findByRole('combobox', { name: 'Route' })).toHaveValue('fast');
    });
  });

  it('switches language and theme and stores only those two choices', async () => {
    renderShell(online);
    await userEvent.click(screen.getByRole('button', { name: /^Language/ }));
    expect(i18n.language).toBe('ja');
    expect(screen.getByText('ダッシュボード')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^テーマ/ }));
    const stored = JSON.parse(localStorage.getItem('frapto.ui') ?? '{}') as Record<string, string>;
    expect(Object.keys(stored).sort()).toEqual(['lang', 'theme']);
    expect(stored['lang']).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');
  });
});
