// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient, type ConnectionInfo } from '@frapto/api-client';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import type { ConnState } from './app/connection/state';
import { ConnectionContext } from './app/connection/useConnectionState';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from './app/live/announcer';
import { FlakyStore, T0, idOf } from './features/chat/testkit';
import type { StoreEnv } from './features/chat/startup';
import { apiOf } from './features/gate/testkit';
import { i18n } from './i18n';
import en from './i18n/en.json';
import ja from './i18n/ja.json';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

const INFO = {
  baseUrl: 'http://127.0.0.1:4141',
  token: new Secret('frl_x'),
  mode: 'attached',
  owned: false,
} as ConnectionInfo;
const ONLINE: ConnState = { kind: 'online', info: INFO, stream: { state: 'open' } as never };

const clientOf = (names: string[]) =>
  ({
    listRoutes: vi.fn(() => Promise.resolve({ routes: names.map((name) => ({ name })) })),
  }) as unknown as AdminClient;

function mount(over: {
  state?: ConnState;
  store?: FlakyStore;
  routes?: string[];
  available?: boolean;
}) {
  const store = over.store ?? new FlakyStore();
  const env: StoreEnv = {
    store,
    status: () => Promise.resolve({ available: over.available ?? true, recovered: 0 }),
  };
  const api = apiOf({
    state: over.state ?? ONLINE,
    client: over.state && over.state.kind !== 'online' ? null : clientOf(over.routes ?? ['alpha']),
  });
  const tree = (a: typeof api) => (
    <ConnectionContext.Provider value={a}>
      <App env={env} />
    </ConnectionContext.Provider>
  );
  const view = render(tree(api));
  const again = (next: Partial<typeof api>) => {
    Object.assign(api, next);
    view.rerender(tree({ ...api }));
  };
  return { store, env, api, again };
}

describe('App', () => {
  it('shows the chat once the store is open and the routes are known', async () => {
    mount({});
    expect(
      await screen.findByRole('textbox', { name: en['composer.message'] }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['chat.newTitle']);
  });

  it('on startup pending entries are recovered to unknown before the list renders', async () => {
    const store = new FlakyStore();
    await store.inner.create({ id: idOf(1), title: 'Left pending', route: 'frapto/auto' }, T0);
    await store.inner.append(
      {
        id: idOf(2),
        conversationId: idOf(1),
        role: 'user',
        text: 'q',
        status: 'complete',
        createdAt: T0,
      },
      T0,
    );
    await store.inner.append(
      {
        id: idOf(3),
        conversationId: idOf(1),
        role: 'answer',
        text: '',
        status: 'pending',
        createdAt: T0,
      },
      T0,
    );
    mount({ store });
    await screen.findByText('Left pending');
    expect(store.calls.indexOf('recoverPending')).toBeGreaterThanOrEqual(0);
    expect(store.calls.indexOf('recoverPending')).toBeLessThan(store.calls.indexOf('list'));
    expect((await store.inner.entries(idOf(1))).map((e) => e.status)).toEqual([
      'complete',
      'unknown',
    ]);
  });

  it('a store that did not open shows the store gate, and its key opens it again', async () => {
    const user = userEvent.setup();
    const store = new FlakyStore();
    store.failing.set('recoverPending', 'io');
    mount({ store });
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.store.title']),
    );
    store.failing.delete('recoverPending');
    await user.click(screen.getByRole('button', { name: en['gate.store.retry'] }));
    expect(
      await screen.findByRole('textbox', { name: en['composer.message'] }),
    ).toBeInTheDocument();
  });

  it('a relay with no route shows the no-routes gate, and nothing is listed behind it', async () => {
    mount({ routes: [] });
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
        en['gate.noRoutes.title'],
      ),
    );
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a relay that is not there shows the relay gate', async () => {
    mount({ state: { kind: 'relay_missing' } });
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.missing.title']),
    );
  });

  it('the open conversation and its unsent text survive the gate taking the screen away', async () => {
    const user = userEvent.setup();
    const store = new FlakyStore();
    await store.inner.create({ id: idOf(1), title: 'Alpha', route: 'frapto/auto' }, T0);
    const m = mount({ store });
    await user.click(await screen.findByRole('button', { name: (n) => n.startsWith('Alpha') }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'),
    );
    await user.click(screen.getByRole('textbox', { name: en['composer.message'] }));
    await user.paste('an unsent thought');
    // The relay goes away: the gate replaces the chat screen.
    act(() => m.again({ state: { kind: 'relay_missing' }, client: null }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.missing.title']),
    );
    expect(screen.queryByRole('textbox', { name: en['composer.message'] })).toBeNull();
    // It comes back: the same conversation is open, with the same unsent text.
    act(() => m.again({ state: ONLINE, client: clientOf(['alpha']) }));
    const field = await screen.findByRole('textbox', { name: en['composer.message'] });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha');
    expect(field).toHaveValue('an unsent thought');
  });

  it('keeps the language and theme keys on the chat screen', async () => {
    mount({});
    await screen.findByRole('textbox', { name: en['composer.message'] });
    expect(
      screen.getAllByRole('button', { name: /language|言語|theme|テーマ/i }).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('speaks Japanese when the language is Japanese', async () => {
    await act(async () => {
      await i18n.changeLanguage('ja');
    });
    mount({});
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ja['chat.newTitle']),
    );
    await waitFor(() => expect(screen.getByText(ja['ledger.empty'])).toBeInTheDocument());
  });
});
