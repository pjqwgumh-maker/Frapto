// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RelayHttpError } from '@frapto/relay-client/browser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import type { ConnState } from '../../app/connection/state';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import { depsFor, done, scripted, text, type Step } from '../../chat/testkit';
import type { RunTurnDeps } from '../../chat/runTurn';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { MemoryStore } from '../../store/memoryStore';
import { apiOf } from '../gate/testkit';
import type { RoutesState } from '../composer/useRoutes';
import { ChatScreen } from './ChatScreen';
import { clock, idOf, ids, T0 } from './testkit';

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
const LOST: ConnState = { kind: 'lost', since: 1, lastGood: INFO };

const routesOf = (names: string[] = ['alpha']): RoutesState => ({
  routes: names,
  status: 'ready',
  reload: vi.fn(),
});

interface Rig {
  store: MemoryStore;
  api: ConnectionApi;
  /** Every request the scripted backends received. */
  requests: { messages: { role: string; content: string }[]; model: string }[];
  queue: RunTurnDeps[];
  createDeps: ReturnType<typeof vi.fn>;
  view: ReturnType<typeof render>;
  again: (over: Partial<ConnectionApi>) => void;
}

function script(r: Pick<Rig, 'queue' | 'requests'>, steps: Step[]) {
  const b = scripted(steps);
  const inner = b.stream.bind(b);
  b.stream = (req, signal) => {
    r.requests.push(req as never);
    return inner(req, signal);
  };
  r.queue.push(depsFor(b));
}

async function setup(
  over: { state?: ConnState; store?: MemoryStore; routes?: RoutesState; steps?: Step[][] } = {},
): Promise<Rig> {
  const store = over.store ?? new MemoryStore();
  const api = apiOf({ state: over.state ?? ONLINE });
  const r = { store, api, requests: [], queue: [] } as unknown as Rig;
  for (const s of over.steps ?? []) script(r, s);
  let n = 0;
  r.createDeps = vi.fn(() => r.queue[Math.min(n++, r.queue.length - 1)] ?? null);
  const now = clock(T0 + 10_000);
  const newId = ids(800);
  const tree = (a: ConnectionApi) => (
    <ConnectionContext.Provider value={a}>
      <ChatScreen
        store={store}
        createDeps={r.createDeps as () => RunTurnDeps | null}
        routes={over.routes ?? routesOf()}
        now={now}
        newId={newId}
        timeZone="UTC"
      />
    </ConnectionContext.Provider>
  );
  r.view = render(tree(api));
  r.again = (next) => {
    Object.assign(api, next);
    r.view.rerender(tree({ ...api }));
  };
  await waitFor(() => expect(screen.queryByText(en['index.loading'])).toBeNull());
  return r;
}

const field = () => screen.getByRole('textbox', { name: en['composer.message'] });
const open = (title: string) => screen.getByRole('button', { name: (n) => n.startsWith(title) });
const sendKey = () => screen.getByRole('button', { name: en['key.send'] });

async function typeAndSend(user: ReturnType<typeof userEvent.setup>, line: string) {
  await user.click(field());
  await user.paste(line);
  await user.click(sendKey());
}

async function seedConversation(store: MemoryStore, n: number, title: string, at = T0) {
  await store.create({ id: idOf(n), title, route: 'frapto/auto' }, at);
}

describe('ChatScreen: the first line', () => {
  it('starts empty: one h1, the first-line hint in the ledger, the composer ready', async () => {
    await setup();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['chat.newTitle']);
    expect(screen.getByText(en['ledger.empty'])).toBeInTheDocument();
    expect(sendKey()).toBeDisabled(); // nothing written yet
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('sending in a new conversation stores it with the first line as its title and keeps it open', async () => {
    const user = userEvent.setup();
    const r = await setup({ steps: [[text('Hi'), done()]] });
    await typeAndSend(user, 'What is a ledger?');
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('What is a ledger?'),
    );
    await waitFor(async () => {
      const list = await r.store.list();
      expect(list.map((c) => c.title)).toEqual(['What is a ledger?']);
    });
    // The index shows it, as the one on screen.
    const row = open('What is a ledger?');
    // It is the one on screen (the selection followed the creation; the open turn was not interrupted).
    await waitFor(() => expect(row).toHaveAttribute('aria-current', 'true'));
    expect(row).toBeInTheDocument();
    await waitFor(async () => {
      const e = await r.store.entries((await r.store.list())[0]!.id);
      expect(e.map((x) => x.status)).toEqual(['complete', 'complete']);
    });
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]?.messages).toEqual([{ role: 'user', content: 'What is a ledger?' }]);
  });

  it('the draft is cleared after the line went out, and kept when nothing could be sent', async () => {
    const user = userEvent.setup();
    const r = await setup({ steps: [[text('ok'), done()]] });
    await typeAndSend(user, 'one');
    await waitFor(() => expect(field()).toHaveValue(''));
    r.again({ state: LOST });
    await user.click(field());
    await user.paste('two');
    expect(field()).toHaveValue('two');
  });
});

describe('ChatScreen: an open conversation', () => {
  it('opens a conversation from the index and shows its entries and its title as the h1', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, 'Release notes');
    await store.append(
      {
        id: idOf(11),
        conversationId: idOf(1),
        role: 'user',
        text: 'Q1',
        status: 'complete',
        createdAt: T0,
      },
      T0,
    );
    await store.append(
      {
        id: idOf(12),
        conversationId: idOf(1),
        role: 'answer',
        text: 'A1',
        status: 'complete',
        createdAt: T0,
      },
      T0,
    );
    await setup({ store });
    await user.click(open('Release notes'));
    await waitFor(() => expect(screen.getByText('A1')).toBeInTheDocument());
    expect(screen.getByText('Q1')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Release notes');
    expect(screen.queryByText(en['ledger.empty'])).toBeNull();
  });

  it('a title is text, never markup, and reads in its own direction', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, '<img src=x onerror=alert(1)>');
    await setup({ store });
    await user.click(open('<img'));
    const h1 = screen.getByRole('heading', { level: 1 });
    await waitFor(() => expect(h1).toHaveTextContent('<img src=x onerror=alert(1)>'));
    expect(h1.querySelector('img')).toBeNull();
    expect(h1.getAttribute('dir')).toBe('auto');
  });

  it('a conversation that cannot be opened says so with a key to try again', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, 'Broken');
    await setup({ store });
    const real = store.entries.bind(store);
    let fail = true;
    store.entries = (id) => (fail ? Promise.reject(new Error('/home/x/db')) : real(id));
    await user.click(open('Broken'));
    expect(await screen.findByText(en['chat.load.failed'])).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('/home/x');
    fail = false;
    await user.click(screen.getByRole('button', { name: en['chat.load.retry'] }));
    await waitFor(() => expect(screen.queryByText(en['chat.load.failed'])).toBeNull());
  });

  it('choosing a route changes the route of the conversation that is stored', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, 'Routes');
    await setup({ store, routes: routesOf(['alpha']) });
    await user.click(open('Routes'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Routes'),
    );
    await user.selectOptions(
      screen.getByRole('combobox', { name: en['composer.routeLabel'] }),
      'route:alpha',
    );
    await waitFor(async () => expect((await store.list())[0]?.route).toBe('route:alpha'));
  });
});

describe('ChatScreen: the connection', () => {
  it('sending is blocked while the connection is lost and says why', async () => {
    const user = userEvent.setup();
    const r = await setup({ state: LOST, steps: [[text('never'), done()]] });
    // Why: the banner, and the composer's own line.
    expect(screen.getByText(en['chat.lost.title'])).toBeInTheDocument();
    expect(screen.getByText(en['composer.paused'])).toBeInTheDocument();
    await user.click(field());
    await user.paste('hello');
    expect(field()).toHaveValue('hello'); // what was written is kept
    expect(sendKey()).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(r.requests).toHaveLength(0);
    expect(r.createDeps).not.toHaveBeenCalled();
    expect(await r.store.list()).toEqual([]);
  });

  it('reconnect after lost does not resend anything', async () => {
    const user = userEvent.setup();
    const r = await setup({
      steps: [[new RelayHttpError(504, 'gateway_timeout', 'm') as never], [text('second'), done()]],
    });
    await typeAndSend(user, 'first');
    // 504: outcome unknown, finished as such; nothing sends it again.
    await waitFor(async () => {
      const list = await r.store.list();
      const e = await r.store.entries(list[0]!.id);
      expect(e.at(-1)?.status).toBe('unknown');
    });
    expect(r.requests).toHaveLength(1);
    r.again({ state: LOST });
    expect(screen.getByText(en['chat.lost.title'])).toBeInTheDocument();
    await user.click(field());
    await user.paste('draft while away');
    r.again({ state: ONLINE });
    await waitFor(() => expect(screen.queryByText(en['chat.lost.title'])).toBeNull());
    await act(async () => {
      await Promise.resolve();
    });
    expect(r.requests).toHaveLength(1); // nothing went out by itself
    expect(field()).toHaveValue('draft while away'); // and the draft is still the person's to send
    expect(sendKey()).toBeEnabled();
  });

  it('the banner key reconnects, and it is the connection layer that does it', async () => {
    const user = userEvent.setup();
    const r = await setup({ state: LOST });
    await user.click(screen.getByRole('button', { name: en['chat.lost.retry'] }));
    expect(r.api.retry).toHaveBeenCalledTimes(1);
  });

  it('the banner is silent: the one announcer region says the connection changed (Gate does)', async () => {
    await setup({ state: LOST });
    const banner = screen.getByText(en['chat.lost.title']).closest('.fr-banner');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBeNull();
  });

  it('a 401 is shown as an auth problem with a reconnect key, and nothing was sent twice', async () => {
    const user = userEvent.setup();
    const r = await setup({ steps: [[new RelayHttpError(401, 'unauthorized', 'm') as never]] });
    await typeAndSend(user, 'hi');
    expect(await screen.findByText(en['chat.auth.title'])).toBeInTheDocument();
    expect(r.requests).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: en['chat.auth.retry'] }));
    expect(r.api.retry).toHaveBeenCalledTimes(1);
    expect(r.requests).toHaveLength(1);
  });
});

describe('ChatScreen: deleting while an answer is coming', () => {
  it('the conversation that is being answered cannot be deleted, another one can', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 2, 'Other', T0 - 1000);
    const r = await setup({ store, steps: [[text('partial '), { abortable: true }]] });
    await typeAndSend(user, 'running now');
    await waitFor(() => expect(screen.getByText(/partial/)).toBeInTheDocument());
    const row = open('running now').closest('li') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: /^Delete/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      within(screen.getByRole('navigation')).getByText(en['index.busyDelete']),
    ).toBeInTheDocument();
    expect((await r.store.list()).map((c) => c.title)).toContain('running now');
    // Another conversation can be deleted meanwhile: the question opens.
    await user.click(
      within(open('Other').closest('li') as HTMLElement).getByRole('button', { name: /^Delete/ }),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.cancel'] }),
    );
    // Stopping ends it; the notice goes.
    await user.click(
      screen.getByRole('button', { name: (n) => n.startsWith(en['key.disconnect']) }),
    );
    await waitFor(() =>
      expect(within(screen.getByRole('navigation')).queryByText(en['index.busyDelete'])).toBeNull(),
    );
  });
});

describe('ChatScreen: language', () => {
  it('has the same words in Japanese', async () => {
    await act(async () => {
      await i18n.changeLanguage('ja');
    });
    await setup({ state: LOST });
    expect(screen.getByText(ja['chat.lost.title'])).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ja['chat.newTitle']);
  });
});
