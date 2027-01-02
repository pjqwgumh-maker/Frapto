// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo, type EventStream } from '@frapto/api-client';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProvider } from '../../app/connection/ConnectionProvider';
import { SourceError, type ConnectionSource } from '../../app/connection/source';
import type { ConnState } from '../../app/connection/state';
import {
  IMMEDIATE,
  __setAnnouncerForTest,
  createAnnouncer,
  currentAnnouncer,
} from '../../app/live/announcer';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { Gate } from './Gate';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

const INFO = {
  baseUrl: 'http://127.0.0.1:4141',
  token: new Secret('frl_x'),
  mode: 'attached',
  owned: false,
} as ConnectionInfo;
const online: ConnState = { kind: 'online', info: INFO, stream: { state: 'open' } as never };
const chat = <p>the chat screen</p>;
const h1 = () => screen.getByRole('heading', { level: 1 });

/** What the announcer has said, after the current task. */
async function spoken() {
  await act(async () => {
    await Promise.resolve();
  });
  currentAnnouncer().flush();
  return currentAnnouncer().spoken();
}

describe('Gate: which screen for which connection', () => {
  it.each([
    [{ kind: 'discovering' }, 'gate.discovering.title'],
    [{ kind: 'relay_missing' }, 'gate.missing.title'],
    [{ kind: 'auth_failed' }, 'gate.auth.title'],
  ] as const)('%j shows its own gate and hides the chat', (state, key) => {
    renderWith(<Gate>{chat}</Gate>, { state });
    expect(h1()).toHaveTextContent(en[key]);
    expect(screen.queryByText('the chat screen')).toBeNull();
  });

  it('online shows the chat, and so does a lost connection (what was on screen stays, marked stale elsewhere)', () => {
    const a = renderWith(<Gate>{chat}</Gate>, { state: online });
    expect(screen.getByText('the chat screen')).toBeInTheDocument();
    expect(screen.queryByRole('main')).toBeNull();
    a.unmount();
    renderWith(<Gate>{chat}</Gate>, {
      state: { kind: 'lost', since: 1, lastGood: INFO },
    });
    expect(screen.getByText('the chat screen')).toBeInTheDocument();
  });

  it('online with no routes shows the no-routes gate; with a store that cannot open, the store gate first', () => {
    const r = renderWith(
      <Gate gate="no_routes" onRecheck={() => undefined}>
        {chat}
      </Gate>,
      { state: online },
    );
    expect(h1()).toHaveTextContent(en['gate.noRoutes.title']);
    r.unmount();
    renderWith(
      <Gate gate="store_unavailable" onRecheck={() => undefined}>
        {chat}
      </Gate>,
      { state: online },
    );
    expect(h1()).toHaveTextContent(en['gate.store.title']);
  });

  it('the extra gates never cover a relay problem: a missing relay still shows the relay gate', () => {
    renderWith(
      <Gate gate="no_routes" onRecheck={() => undefined}>
        {chat}
      </Gate>,
      { state: { kind: 'relay_missing' } },
    );
    expect(h1()).toHaveTextContent(en['gate.missing.title']);
  });

  it('the extra gate keys call the recheck the page gave, and nothing else', async () => {
    const user = userEvent.setup();
    const recheck = vi.fn();
    const { api } = renderWith(
      <Gate gate="no_routes" onRecheck={recheck}>
        {chat}
      </Gate>,
      { state: online },
    );
    await user.click(screen.getByRole('button', { name: en['gate.retry'] }));
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(api.retry).not.toHaveBeenCalled();
    expect(api.start).not.toHaveBeenCalled();
  });

  it('every gate has one h1, one main, and never two live regions of its own', () => {
    for (const state of [
      { kind: 'discovering' },
      { kind: 'relay_missing' },
      { kind: 'auth_failed' },
    ] as ConnState[]) {
      const r = renderWith(<Gate>{chat}</Gate>, { state });
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      expect(screen.getAllByRole('main')).toHaveLength(1);
      expect(
        document.querySelectorAll('[aria-live], [role="status"], [role="alert"]'),
      ).toHaveLength(
        1, // the announcer's region
      );
      expect(document.querySelectorAll('[data-announcer]')).toHaveLength(1);
      r.unmount();
    }
  });
});

describe('Gate: announcements', () => {
  it('gate announces state changes through the single live region', async () => {
    const { again } = renderWith(<Gate>{chat}</Gate>, { state: { kind: 'discovering' } });
    expect(await spoken()).toContain(en['gate.discovering.title']);
    again({ state: { kind: 'relay_missing' } });
    expect(await spoken()).toContain(en['gate.missing.title']);
    again({ state: { kind: 'relay_missing' }, starting: true });
    expect(await spoken()).toContain(en['gate.starting.title']);
    again({ starting: false, state: { kind: 'auth_failed' } });
    expect(await spoken()).toContain(en['gate.auth.title']);
    // The gate is gone: the person is told the line is through, once.
    again({ state: online });
    expect(await spoken()).toContain(en['gate.connected']);
  });

  it('a lost connection is said once, and the return is said as connected', async () => {
    const { again } = renderWith(<Gate>{chat}</Gate>, { state: online });
    expect(await spoken()).toBe('');
    again({ state: { kind: 'lost', since: 1, lastGood: INFO } });
    expect(await spoken()).toContain(en['gate.lost']);
    // What was on screen stays: a lost connection is not a gate.
    expect(screen.getByText('the chat screen')).toBeInTheDocument();
    again({ state: online });
    expect(await spoken()).toContain(en['gate.connected']);
  });

  it('says nothing about the connection when it was never gated (a start with a relay already running)', async () => {
    renderWith(<Gate>{chat}</Gate>, { state: online });
    expect(await spoken()).toBe('');
  });

  it('speaks Japanese in Japanese', async () => {
    await setLang('ja');
    renderWith(<Gate>{chat}</Gate>, { state: { kind: 'relay_missing' } });
    expect(await spoken()).toContain(ja['gate.missing.title']);
    expect(h1()).toHaveTextContent(ja['gate.missing.title']);
  });
});

describe('Gate with the real connection layer', () => {
  const infoSource = (over: Partial<ConnectionSource>): ConnectionSource => ({
    kind: 'tauri',
    read: () => Promise.reject(new SourceError('not_found')),
    ...over,
  });
  const stream = { status: { state: 'connecting' }, close: vi.fn(), retry: vi.fn() };
  const healthy = () =>
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status: 'ok', version: 'x' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ) as unknown as typeof fetch;

  function mount(source: ConnectionSource) {
    return render(
      <ConnectionProvider
        source={source}
        fetch={healthy()}
        openStream={(() => stream as unknown as EventStream) as never}
      >
        <Gate>{chat}</Gate>
      </ConnectionProvider>,
    );
  }

  it('the start button calls source.start exactly once and disables itself while waiting', async () => {
    const user = userEvent.setup();
    let finish: (i: ConnectionInfo) => void = () => undefined;
    const start = vi.fn(
      () =>
        new Promise<ConnectionInfo>((resolve) => {
          finish = resolve;
        }),
    );
    let relayUp = false;
    const source = infoSource({
      read: () => (relayUp ? Promise.resolve(INFO) : Promise.reject(new SourceError('not_found'))),
      start,
    });
    mount(source);
    const key = await screen.findByRole('button', { name: en['gate.start'] });
    expect(start).not.toHaveBeenCalled(); // found nothing, started nothing
    await user.click(key);
    await user.click(screen.getByRole('button', { name: en['gate.starting'] }));
    await user.keyboard('{Enter}');
    expect(start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: en['gate.starting'] })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    // The relay comes up: the gate gives way to the chat.
    relayUp = true;
    await act(async () => {
      finish(INFO);
    });
    await waitFor(() => expect(screen.getByText('the chat screen')).toBeInTheDocument());
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a failed start shows its fixed sentence and offers the start again, never the failure text', async () => {
    const PEER = 'spawn /home/bob/bin/frapto-relay ENOENT';
    const source = infoSource({ start: () => Promise.reject(new SourceError('start_failed')) });
    const { container } = mount(source);
    await user_click(await screen.findByRole('button', { name: en['gate.start'] }));
    expect(await screen.findByText(en['gate.missing.startFailed'])).toBeInTheDocument();
    expect(container.textContent).not.toContain(PEER);
    expect(screen.getByRole('button', { name: en['gate.start'] })).toBeEnabled();
  });

  it('a relay that is missing at launch is never started by the page', async () => {
    const start = vi.fn();
    mount(infoSource({ start }));
    await screen.findByRole('button', { name: en['gate.start'] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(start).not.toHaveBeenCalled();
  });
});

async function user_click(el: HTMLElement) {
  await userEvent.setup().click(el);
}
