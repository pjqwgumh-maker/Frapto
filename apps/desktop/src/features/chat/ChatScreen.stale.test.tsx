// SPDX-License-Identifier: Apache-2.0
// ChatScreen keeps its own guard (no deps while the connection is stale) besides the Composer's `disabled`.
// Composer is replaced here by a stub that sends no matter what, so the guard in ChatScreen is tested on its
// own and not through the Composer's (review I5: the two guards must each be able to fail a test).
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionContext } from '../../app/connection/useConnectionState';
import type { ConnState } from '../../app/connection/state';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import { i18n } from '../../i18n';
import { MemoryStore } from '../../store/memoryStore';
import { apiOf } from '../gate/testkit';
import type { RoutesState } from '../composer/useRoutes';
import { ChatScreen } from './ChatScreen';
import { useChatNav } from './useChatNav';
import { clock, ids, T0 } from './testkit';

vi.mock('../composer/Composer', () => ({
  Composer: (p: { onSend: (t: string) => unknown }) => (
    <button type="button" onClick={() => void p.onSend('forced line')}>
      force send
    </button>
  ),
}));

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
const routes: RoutesState = { routes: ['alpha'], status: 'ready', reload: vi.fn() };

function Host(p: { createDeps: () => null; newId: () => string; store: MemoryStore }) {
  const nav = useChatNav(p.newId);
  return (
    <ChatScreen
      store={p.store}
      createDeps={p.createDeps}
      routes={routes}
      nav={nav}
      now={clock(T0 + 10_000)}
      newId={p.newId}
      timeZone="UTC"
    />
  );
}

async function press(state: ConnState) {
  const store = new MemoryStore();
  const createDeps = vi.fn(() => null);
  render(
    <ConnectionContext.Provider value={apiOf({ state })}>
      <Host createDeps={createDeps} newId={ids(900)} store={store} />
    </ConnectionContext.Provider>,
  );
  await userEvent.setup().click(await screen.findByRole('button', { name: 'force send' }));
  return createDeps;
}

describe('ChatScreen: the stale-connection guard on its own', () => {
  it('never asks for request dependencies while the connection is lost', async () => {
    const createDeps = await press({ kind: 'lost', since: 1, lastGood: INFO });
    expect(createDeps).not.toHaveBeenCalled();
  });

  it('asks for them when the connection is online (the stub really does send)', async () => {
    const createDeps = await press({
      kind: 'online',
      info: INFO,
      stream: { state: 'open' } as never,
    });
    expect(createDeps).toHaveBeenCalledTimes(1);
  });
});
