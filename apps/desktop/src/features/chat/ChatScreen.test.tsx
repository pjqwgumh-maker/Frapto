// SPDX-License-Identifier: Apache-2.0
import { Secret, type ConnectionInfo } from '@frapto/api-client';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RelayHttpError } from '@frapto/relay-client/browser';
import type { ReactNode } from 'react';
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
import type { ConversationStore } from '../../store/types';
import { apiOf } from '../gate/testkit';
import type { RoutesState } from '../composer/useRoutes';
import { ChatScreen } from './ChatScreen';
import { useChatNav } from './useChatNav';
import { clock, FlakyStore, idOf, ids, T0 } from './testkit';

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

/** What App does: the navigation state lives in the parent, and the screen can be taken away and put back. */
function Host(p: {
  screen: (nav: ReturnType<typeof useChatNav>) => ReactNode;
  newId: () => string;
}) {
  const nav = useChatNav(p.newId);
  return <>{p.screen(nav)}</>;
}
interface Rig {
  store: ConversationStore;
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
  over: {
    state?: ConnState;
    store?: ConversationStore;
    routes?: RoutesState;
    steps?: Step[][];
  } = {},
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
      <Host
        newId={newId}
        screen={(nav) => (
          <ChatScreen
            store={store}
            createDeps={r.createDeps as () => RunTurnDeps | null}
            routes={over.routes ?? routesOf()}
            nav={nav}
            now={now}
            newId={newId}
            timeZone="UTC"
          />
        )}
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

async function seedConversation(store: ConversationStore, n: number, title: string, at = T0) {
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

  it.each([
    [429, 'rate_limited'],
    [500, 'internal_error'],
    [503, 'all_targets_failed'],
    [400, 'bad_request'],
  ])(
    'a %i is a failed answer and not an auth problem: no auth banner, the composer still works',
    async (status, type) => {
      const user = userEvent.setup();
      const r = await setup({
        steps: [[new RelayHttpError(status, type, 'm') as never], [text('next'), done()]],
      });
      await typeAndSend(user, 'first');
      await waitFor(async () => {
        const list = await r.store.list();
        const e = await r.store.entries(list[0]!.id);
        expect(e.at(-1)?.status).toBe('failed');
      });
      expect(screen.queryByText(en['chat.auth.title'])).toBeNull();
      expect(screen.queryByRole('button', { name: en['chat.auth.retry'] })).toBeNull();
      expect(field()).toBeEnabled();
      await typeAndSend(user, 'second');
      await waitFor(() => expect(r.requests).toHaveLength(2)); // sent by the person, not by the screen
    },
  );
});

describe('ChatScreen: the auth banner and reconnecting', () => {
  it('the banner goes once the connection layer has read the access again, and the refused line is not sent', async () => {
    // Found by the e2e run (Task 18): Reconnect re-read the token, but "Reconnect to read the current access
    // again" stayed on screen until the next line was sent.
    const user = userEvent.setup();
    const r = await setup({ steps: [[new RelayHttpError(401, 'unauthorized', 'm') as never]] });
    await typeAndSend(user, 'refused line');
    expect(await screen.findByText(en['chat.auth.title'])).toBeInTheDocument();

    // A render with the same details (or one more state change of the same access) keeps it.
    r.again({ state: { ...ONLINE } });
    expect(screen.getByText(en['chat.auth.title'])).toBeInTheDocument();

    // The details were read again (a new object: what `refreshed` does): the banner has done its job.
    const fresh = { ...INFO, token: new Secret('frl_y') } as ConnectionInfo;
    r.again({ state: { kind: 'online', info: fresh, stream: { state: 'open' } as never } });
    await waitFor(() => expect(screen.queryByText(en['chat.auth.title'])).toBeNull());
    // The failed answer stays on screen as failed, and nothing was sent by reconnecting.
    expect(screen.getByText(en['cord.failed'])).toBeInTheDocument();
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

describe('ChatScreen: leaving while the first line is being stored', () => {
  it('another conversation chosen meanwhile keeps the screen, shows nothing of the left send, and can send', async () => {
    const user = userEvent.setup();
    const store = new FlakyStore();
    await seedConversation(store, 2, 'Other', T0 - 1000);
    const r = await setup({
      store,
      steps: [
        [text('A-ANSWER'), done()],
        [text('B-ANSWER'), done()],
      ],
    });
    const creates = store.calls.filter((c) => c === 'create').length; // the seeding above
    const release = store.hold('create', creates + 1);
    await typeAndSend(user, 'from the draft');
    await waitFor(() =>
      expect(store.calls.filter((c) => c === 'create')).toHaveLength(creates + 1),
    );
    await user.click(open('Other'));
    await waitFor(() => expect(open('Other')).toHaveAttribute('aria-current', 'true'));
    await act(async () => {
      release();
    });
    await waitFor(async () =>
      expect((await store.inner.list()).map((c) => c.title)).toContain('from the draft'),
    );
    // The selection was not pulled back, nothing went out, and nothing of the left send is on this screen.
    expect(open('Other')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Other');
    expect(r.requests).toHaveLength(0);
    expect(screen.queryByText('A-ANSWER')).toBeNull();
    const ledger = screen.getByRole('region', { name: en['ledger.label'] });
    expect(within(ledger).queryByText('from the draft')).toBeNull();
    // The conversation that is open can send at once; only its line goes out.
    await typeAndSend(user, 'from B');
    await waitFor(() => expect(screen.getByText('B-ANSWER')).toBeInTheDocument());
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]?.messages.at(-1)?.content).toBe('from B');
    expect(screen.queryByText('A-ANSWER')).toBeNull();
  });
});

describe('ChatScreen: the answer before is not drawn twice', () => {
  it('while the next answer is being stored, the last answer is on screen once', async () => {
    const user = userEvent.setup();
    const store = new FlakyStore();
    await setup({
      store,
      steps: [
        [text('FIRST-ANSWER'), done()],
        [text('SECOND'), done()],
      ],
    });
    await typeAndSend(user, 'one');
    await waitFor(() => expect(screen.getByText('FIRST-ANSWER')).toBeInTheDocument());
    await waitFor(() => expect(store.calls.filter((c) => c === 'finish')).toHaveLength(1));
    const appends = store.calls.filter((c) => c === 'append').length;
    const release = store.hold('append', appends + 2); // the pending answer of the second line
    await typeAndSend(user, 'two');
    await waitFor(() =>
      expect(store.calls.filter((c) => c === 'append')).toHaveLength(appends + 2),
    );
    expect(screen.getAllByText('FIRST-ANSWER')).toHaveLength(1);
    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByText('SECOND')).toBeInTheDocument());
    expect(screen.getAllByText('FIRST-ANSWER')).toHaveLength(1);
  });
});

describe('ChatScreen: one unsent text per conversation', () => {
  it('switching conversations neither carries the text over nor loses it', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, 'Alpha', T0);
    await seedConversation(store, 2, 'Beta', T0 - 1000);
    await setup({ store });
    await user.click(open('Alpha'));
    await waitFor(() => expect(field()).toBeEnabled());
    await user.click(field());
    await user.paste('half a thought for Alpha');
    await user.click(open('Beta'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta'),
    );
    expect(field()).toHaveValue('');
    await user.click(field());
    await user.paste('Beta words');
    await user.click(open('Alpha'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'),
    );
    expect(field()).toHaveValue('half a thought for Alpha');
    await user.click(open('Beta'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta'),
    );
    expect(field()).toHaveValue('Beta words');
  });

  it('the text written in a new conversation is there when the screen comes back to it', async () => {
    const user = userEvent.setup();
    const store = new MemoryStore();
    await seedConversation(store, 1, 'Alpha', T0);
    await setup({ store });
    await user.click(field());
    await user.paste('not sent yet');
    await user.click(open('Alpha'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Alpha'),
    );
    expect(field()).toHaveValue('');
    // Deleting the open conversation leaves no conversation selected: the new one, as it was left.
    await user.click(
      within(open('Alpha').closest('li') as HTMLElement).getByRole('button', { name: /^Delete/ }),
    );
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['chat.newTitle']),
    );
    expect(field()).toHaveValue('not sent yet');
  });

  it('a line that went out is not put back, and what is written next is the next line', async () => {
    const user = userEvent.setup();
    await setup({ steps: [[text('ok'), done()]] });
    await typeAndSend(user, 'sent line');
    await waitFor(() => expect(screen.getByText('ok')).toBeInTheDocument());
    expect(field()).toHaveValue('');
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
