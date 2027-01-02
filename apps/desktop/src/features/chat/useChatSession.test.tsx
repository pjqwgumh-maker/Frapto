// SPDX-License-Identifier: Apache-2.0
import { act, renderHook, waitFor } from '@testing-library/react';
import { RelayHttpError, StreamInterrupted, type ChatRequest } from '@frapto/relay-client/browser';
import { beforeEach, describe, expect, it } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import { depsFor, done, scripted, text, type Step } from '../../chat/testkit';
import type { RunTurnDeps } from '../../chat/runTurn';
import { MemoryStore } from '../../store/memoryStore';
import type { ConversationStore, Entry } from '../../store/types';
import { MAX_CONTEXT_CHARS } from '../../chat/context';
import { clock, FlakyStore, idOf, ids, T0 } from './testkit';
import { entryStatusOf, titleFrom, useChatSession, type ChatSession } from './useChatSession';

beforeEach(() => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
});

const DRAFT = idOf(500);

interface Rig {
  store: ConversationStore;
  /** What each `createDeps()` call hands out, in order; the last one repeats. */
  queue: RunTurnDeps[];
  created: string[];
  requests: ChatRequest[];
}

function rig(store: ConversationStore = new MemoryStore()): Rig {
  return { store, queue: [], created: [], requests: [] };
}

/** Queues one scripted backend; every request it receives lands in `r.requests`. */
function script(r: Rig, steps: Step[]) {
  const b = scripted(steps);
  const inner = b.stream.bind(b);
  b.stream = (req, signal) => {
    r.requests.push(req);
    return inner(req, signal);
  };
  r.queue.push(depsFor(b));
  return b;
}

function mount(r: Rig, id = DRAFT, over: { hasDeps?: () => boolean } = {}) {
  let n = 0;
  const now = clock();
  const newId = ids(1);
  return renderHook(
    ({ id }) =>
      useChatSession(
        r.store,
        () => {
          if (over.hasDeps && !over.hasDeps()) return null;
          const d = r.queue[Math.min(n, r.queue.length - 1)];
          n++;
          return d ?? null;
        },
        id,
        { now, newId, onCreated: (cid) => r.created.push(cid) },
      ),
    { initialProps: { id } },
  );
}

async function ready(h: { result: { current: ChatSession } }) {
  await waitFor(() => expect(h.result.current.status).toBe('ready'));
}

/** Sends and waits until the turn is over and saved (the entry left `pending`). */
async function sendAndSettle(h: { result: { current: ChatSession } }, line: string) {
  let ok: boolean | undefined;
  await act(async () => {
    ok = await h.result.current.send(line);
  });
  await waitFor(() => {
    const last = h.result.current.entries.at(-1);
    expect(last?.status).not.toBe('pending');
  });
  return ok;
}

const stored = async (store: ConversationStore, id = DRAFT): Promise<Entry[]> => store.entries(id);

describe('useChatSession: sending', () => {
  it('send appends the user entry then a pending answer before the request starts', async () => {
    const r = rig();
    let seen: Entry[] = [];
    r.queue.push(
      depsFor({
        stream() {
          return (async function* () {
            seen = await r.store.entries(DRAFT); // what the store holds when the request starts
            yield text('hi');
            yield done();
          })();
        },
      }),
    );
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'Hello there');
    expect(seen.map((e) => [e.role, e.status, e.text])).toEqual([
      ['user', 'complete', 'Hello there'],
      ['answer', 'pending', ''],
    ]);
  });

  it('complete answer is finished with complete and its stamp', async () => {
    const r = rig();
    script(r, [
      { type: 'meta', meta: { route: 'work', target: 'openai/gpt-4o-mini', attempts: 2 } },
      text('Three '),
      text('lines.'),
      done(),
    ]);
    const h = mount(r);
    await ready(h);
    expect(await sendAndSettle(h, 'Summarise')).toBe(true);
    const [u, a] = await stored(r.store);
    expect(u).toMatchObject({ role: 'user', status: 'complete', text: 'Summarise' });
    expect(a).toMatchObject({ role: 'answer', status: 'complete', text: 'Three lines.' });
    expect(a?.stamp).toEqual({ route: 'work', target: 'openai/gpt-4o-mini', attempts: 2 });
    expect(h.result.current.entries.at(-1)).toMatchObject({
      status: 'complete',
      text: 'Three lines.',
    });
  });

  it('a cut stream is finished as partial with the text that arrived', async () => {
    const r = rig();
    script(r, [text('Hello wor'), new StreamInterrupted('dropped', 'm', 'Hello wor')]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'Hi');
    const a = (await stored(r.store))[1];
    expect(a).toMatchObject({ status: 'partial', text: 'Hello wor' });
  });

  it('a 504 is finished as unknown and the next send does not include that exchange', async () => {
    const r = rig();
    script(r, [new RelayHttpError(504, 'gateway_timeout', 'PEER WORDS')]);
    script(r, [text('fine'), done()]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'first');
    expect((await stored(r.store))[1]).toMatchObject({ status: 'unknown', text: '' });
    expect(r.requests).toHaveLength(1); // never retried
    await sendAndSettle(h, 'second');
    expect(r.requests).toHaveLength(2);
    expect(r.requests[1]?.messages).toEqual([{ role: 'user', content: 'second' }]);
  });

  it('stop finishes the entry as stopped', async () => {
    const r = rig();
    script(r, [text('abc '), { abortable: true }]);
    const h = mount(r);
    await ready(h);
    await act(async () => {
      await h.result.current.send('go');
    });
    await waitFor(() => expect(h.result.current.live.status).toBe('streaming'));
    expect(h.result.current.busy).toBe(true);
    act(() => h.result.current.stop());
    await waitFor(() => expect(h.result.current.entries.at(-1)?.status).toBe('stopped'));
    expect((await stored(r.store))[1]).toMatchObject({ status: 'stopped', text: 'abc ' });
    expect(h.result.current.busy).toBe(false);
  });

  it('switching conversations mid-stream aborts and finishes the entry as stopped', async () => {
    const r = rig();
    const b = script(r, [text('abc '), { abortable: true }]);
    const h = mount(r);
    await ready(h);
    await act(async () => {
      await h.result.current.send('go');
    });
    await waitFor(() => expect(h.result.current.live.status).toBe('streaming'));
    h.rerender({ id: idOf(501) });
    await waitFor(async () =>
      expect((await stored(r.store))[1]).toMatchObject({ status: 'stopped', text: 'abc ' }),
    );
    expect(b.signals[0]?.aborted).toBe(true);
    // The other conversation is shown as it is: empty, idle, not busy.
    await ready(h);
    expect(h.result.current.entries).toEqual([]);
    expect(h.result.current.busy).toBe(false);
    expect(h.result.current.live.status).toBe('idle');
  });

  it('a store failure during finish shows the fixed message and keeps the text on screen', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    script(r, [text('Kept text'), done()]);
    const h = mount(r);
    await ready(h);
    store.failing.set('finish', 'io'); // only the end of the turn calls finish
    await act(async () => {
      await h.result.current.send('q');
    });
    await waitFor(() => expect(h.result.current.error).toBeDefined());
    expect(h.result.current.error).toEqual({ code: 'io' });
    expect(h.result.current.entries.at(-1)).toMatchObject({
      status: 'complete',
      text: 'Kept text',
    });
    // The store still holds it as pending (a restart turns that into unknown, D10).
    expect((await store.inner.entries(DRAFT))[1]?.status).toBe('pending');
  });

  it('a failed user append sends nothing, says why and gives the line back', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    script(r, [text('x'), done()]);
    const h = mount(r);
    await ready(h);
    store.failing.set('append', 'store_full');
    let ok: boolean | undefined;
    await act(async () => {
      ok = await h.result.current.send('q');
    });
    expect(ok).toBe(false);
    expect(r.requests).toHaveLength(0);
    expect(h.result.current.error).toEqual({ code: 'store_full' });
    expect(h.result.current.busy).toBe(false);
  });

  it('a failed pending-answer append sends nothing', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    script(r, [text('x'), done()]);
    const h = mount(r);
    await ready(h);
    let appends = 0;
    const real = store.append;
    store.append = (e, now) => (++appends === 2 ? Promise.reject(new Error('disk')) : real(e, now));
    let ok: boolean | undefined;
    await act(async () => {
      ok = await h.result.current.send('q');
    });
    expect(ok).toBe(false);
    expect(r.requests).toHaveLength(0);
    expect(h.result.current.error).toEqual({ code: undefined });
  });

  it('no connection: nothing is stored or sent and send says no', async () => {
    const r = rig();
    script(r, [text('x'), done()]);
    const h = mount(r, DRAFT, { hasDeps: () => false });
    await ready(h);
    let ok: boolean | undefined;
    await act(async () => {
      ok = await h.result.current.send('q');
    });
    expect(ok).toBe(false);
    expect(r.requests).toHaveLength(0);
    expect(await r.store.list()).toEqual([]);
  });

  it('a second send while an answer is coming is refused and stores nothing', async () => {
    const r = rig();
    script(r, [text('a'), { abortable: true }]);
    const h = mount(r);
    await ready(h);
    await act(async () => {
      await h.result.current.send('one');
    });
    let second: boolean | undefined;
    await act(async () => {
      second = await h.result.current.send('two');
    });
    expect(second).toBe(false);
    expect(h.result.current.entries).toHaveLength(2);
    act(() => h.result.current.stop());
    await waitFor(() => expect(h.result.current.entries.at(-1)?.status).toBe('stopped'));
  });

  it('never sends again by itself: one request per send, whatever happens after', async () => {
    const r = rig();
    script(r, [new StreamInterrupted('idle', 'm', '')]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'q');
    h.rerender({ id: DRAFT });
    expect(r.requests).toHaveLength(1);
  });

  it('a conversation removed while the answer comes is not an error and is not brought back', async () => {
    const r = rig();
    script(r, [text('abc '), { abortable: true }]);
    const h = mount(r);
    await ready(h);
    await act(async () => {
      await h.result.current.send('go');
    });
    await waitFor(() => expect(h.result.current.live.status).toBe('streaming'));
    await r.store.remove(DRAFT);
    act(() => h.result.current.stop());
    await waitFor(() => expect(h.result.current.busy).toBe(false));
    await waitFor(() => expect(h.result.current.entries.at(-1)?.status).toBe('stopped'));
    expect(h.result.current.error).toBeNull();
    expect(await r.store.list()).toEqual([]);
  });
});

describe('useChatSession: leaving a conversation while its send is still being stored', () => {
  const OTHER = idOf(501);
  // Rule: a send belongs to the conversation (and the visit) it began in. Once the person has gone elsewhere
  // the request is not sent and nothing of it is shown or selected there; what was already written stays,
  // and the answer row that was written is closed as `stopped` (nothing was sent, nothing is pending).
  const STAGES: [string, 'create' | 'append', number][] = [
    ['creating the conversation', 'create', 1],
    ['storing the line', 'append', 1],
    ['storing the pending answer', 'append', 2],
  ];

  it.each(STAGES)('leaving while %s sends nothing and shows nothing of it', async (_n, m, nth) => {
    const store = new FlakyStore();
    const r = rig(store);
    const b = script(r, [text('A-ANSWER'), done()]);
    const h = mount(r);
    await ready(h);
    const release = store.hold(m, nth);
    let sent: Promise<boolean> | undefined;
    act(() => {
      sent = h.result.current.send('from A');
    });
    // The store is at the held call: the person leaves now.
    await waitFor(() => expect(store.calls.filter((c) => c === m)).toHaveLength(nth));
    h.rerender({ id: OTHER });
    await ready(h);
    await act(async () => {
      release();
      await sent;
    });
    await waitFor(async () => {
      const rows = await store.entries(DRAFT).catch(() => []);
      expect(rows.every((e) => e.status !== 'pending')).toBe(true);
    });
    // Nothing went out, and the other conversation shows and selects nothing of it.
    expect(b.calls).toBe(0);
    expect(h.result.current.live.status).toBe('idle');
    expect(h.result.current.busy).toBe(false);
    expect(h.result.current.entries).toEqual([]);
    expect(h.result.current.conversation).toBeUndefined();
    expect(r.created).toEqual(m === 'create' ? [] : [DRAFT]);
    // What was written stays, and no row is left pending.
    const rows = await store.entries(DRAFT).catch(() => []);
    for (const e of rows) expect(e.status).not.toBe('pending');
    if (nth === 2)
      expect(rows.map((e) => [e.role, e.status])).toEqual([
        ['user', 'complete'],
        ['answer', 'stopped'],
      ]);
  });

  it('the conversation it was left for can send at once, and only its own line goes out', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    script(r, [text('A-ANSWER'), done()]); // never used
    script(r, [text('B-ANSWER'), done()]);
    const h = mount(r);
    await ready(h);
    const release = store.hold('append', 1);
    let sent: Promise<boolean> | undefined;
    act(() => {
      sent = h.result.current.send('from A');
    });
    h.rerender({ id: OTHER });
    await ready(h);
    expect(await sendAndSettle(h, 'from B')).toBe(true);
    await act(async () => {
      release();
      await sent;
    });
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]?.messages.at(-1)?.content).toBe('from B');
    expect(h.result.current.entries.map((e) => e.text)).toEqual(['from B', 'B-ANSWER']);
    expect(JSON.stringify(h.result.current.live)).not.toContain('A-ANSWER');
  });

  it('coming back to the same conversation does not revive the send that was left', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    const b = script(r, [text('A-ANSWER'), done()]);
    const h = mount(r);
    await ready(h);
    const release = store.hold('append', 1);
    let sent: Promise<boolean> | undefined;
    act(() => {
      sent = h.result.current.send('from A');
    });
    h.rerender({ id: OTHER });
    await ready(h);
    h.rerender({ id: DRAFT });
    await ready(h);
    await act(async () => {
      release();
      await sent;
    });
    expect(b.calls).toBe(0);
    expect(h.result.current.busy).toBe(false);
    expect(h.result.current.live.status).toBe('idle');
  });
});

describe('useChatSession: the previous answer is not drawn twice', () => {
  it('while the next pending answer is being stored the turn shown is idle, not the last answer again', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    script(r, [text('FIRST'), done()]);
    script(r, [text('SECOND'), done()]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'one');
    expect(h.result.current.live.text).toBe('FIRST');
    const release = store.hold('append', 4); // the pending answer of the second send
    let sent: Promise<boolean> | undefined;
    act(() => {
      sent = h.result.current.send('two');
    });
    await waitFor(() => expect(store.calls.filter((c) => c === 'append')).toHaveLength(4));
    expect(h.result.current.live.status).toBe('idle');
    expect(h.result.current.live.text).toBe('');
    await act(async () => {
      release();
      await sent;
    });
    await waitFor(() => expect(h.result.current.entries.at(-1)?.text).toBe('SECOND'));
  });
});

describe('useChatSession: context', () => {
  it('context sent to the relay excludes non-complete exchanges and trims to 48000 chars', async () => {
    const r = rig();
    // Three finished exchanges of which the oldest will not fit, then one of each kind that is not kept.
    const big = 'x'.repeat(MAX_CONTEXT_CHARS / 2 - 100);
    script(r, [text(big), done()]); // 1: complete (big)
    script(r, [text('small'), done()]); // 2: complete
    script(r, [text('cut'), new StreamInterrupted('dropped', 'm', 'cut')]); // 3: partial
    script(r, [new RelayHttpError(504, 'gateway_timeout', 'x')]); // 4: unknown
    script(r, [text('last'), done()]); // 5: the one whose request we look at
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'q1');
    await sendAndSettle(h, 'q2');
    await sendAndSettle(h, 'q3');
    await sendAndSettle(h, 'q4');
    await sendAndSettle(h, 'q5');
    const last = r.requests[4]!.messages;
    // q3 / q4 (partial, unknown) are out; q5 is the new line.
    expect(last.map((m) => (m.content ?? '').slice(0, 5))).not.toContain('q3');
    expect(last.map((m) => m.content)).not.toContain('cut');
    expect(last.at(-1)).toEqual({ role: 'user', content: 'q5' });
    const total = last.reduce((n, m) => n + (m.content ?? '').length, 0);
    expect(total).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
    // Roles alternate.
    last.forEach((m, i) => expect(m.role).toBe(i % 2 === 0 ? 'user' : 'assistant'));
    expect(last.length % 2).toBe(1);
  });

  it('what it sends is the conversation as it was stored, in order', async () => {
    const r = rig();
    script(r, [text('A1'), done()]);
    script(r, [text('A2'), done()]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'Q1');
    await sendAndSettle(h, 'Q2');
    expect(r.requests[1]).toEqual({
      model: 'frapto/auto',
      messages: [
        { role: 'user', content: 'Q1' },
        { role: 'assistant', content: 'A1' },
        { role: 'user', content: 'Q2' },
      ],
    });
  });

  it('the conversation route is the model of the request', async () => {
    const r = rig();
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    await act(async () => {
      await h.result.current.setRoute('route:fast');
    });
    expect(h.result.current.route).toBe('route:fast');
    await sendAndSettle(h, 'q');
    expect(r.requests[0]?.model).toBe('route:fast');
    expect((await r.store.list())[0]?.route).toBe('route:fast');
    await act(async () => {
      await h.result.current.setRoute('frapto/auto');
    });
    expect((await r.store.list())[0]?.route).toBe('frapto/auto');
  });
});

describe('useChatSession: conversations and titles', () => {
  it('a first send in an unsaved conversation creates it, with the first line as its title', async () => {
    const r = rig();
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    expect(h.result.current.conversation).toBeUndefined();
    await sendAndSettle(h, 'Release notes draft\nsecond line');
    expect(await r.store.list()).toMatchObject([
      { id: DRAFT, title: 'Release notes draft', route: 'frapto/auto' },
    ]);
    expect(r.created).toEqual([DRAFT]);
    expect(h.result.current.conversation?.title).toBe('Release notes draft');
  });

  it('the first user line becomes the title when the title is the default, capped at 120 characters', async () => {
    const r = rig();
    await r.store.create({ id: DRAFT, title: '', route: 'frapto/auto' }, T0);
    script(r, [text('ok'), done()]);
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    const long = 'あ'.repeat(200);
    await sendAndSettle(h, long);
    const title = (await r.store.list())[0]!.title;
    expect(Array.from(title)).toHaveLength(120);
    // A second message does not rename it.
    await sendAndSettle(h, 'another');
    expect((await r.store.list())[0]!.title).toBe(title);
  });

  it('a title the person chose is never replaced', async () => {
    const r = rig();
    await r.store.create({ id: DRAFT, title: 'Mine', route: 'frapto/auto' }, T0);
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'something else');
    expect((await r.store.list())[0]!.title).toBe('Mine');
  });

  it('an exchange of unknown outcome is not sent again as context, even when text was stored with it', async () => {
    const r = rig();
    await r.store.create({ id: DRAFT, title: 'Old', route: 'frapto/auto' }, T0);
    const put = (n: number, role: 'user' | 'answer', text: string, status: Entry['status']) =>
      r.store.append({ id: idOf(n), conversationId: DRAFT, role, text, status, createdAt: T0 }, T0);
    await put(600, 'user', 'kept question', 'complete');
    await put(601, 'answer', 'kept answer', 'complete');
    await put(602, 'user', 'unsure question', 'complete');
    await put(603, 'answer', 'maybe this text', 'unknown');
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    await sendAndSettle(h, 'next');
    expect(r.requests[0]?.messages).toEqual([
      { role: 'user', content: 'kept question' },
      { role: 'assistant', content: 'kept answer' },
      { role: 'user', content: 'next' },
    ]);
  });

  it('a title that cannot be stored does not stop the message from going', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    await store.inner.create({ id: DRAFT, title: '', route: 'frapto/auto' }, T0);
    store.failing.set('rename', 'io');
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    expect(await sendAndSettle(h, 'q')).toBe(true);
    expect(r.requests).toHaveLength(1);
  });

  it('opens a stored conversation with its entries, and another one shows only its own', async () => {
    const r = rig();
    await r.store.create({ id: DRAFT, title: 'A', route: 'route:x' }, T0);
    await r.store.append(
      {
        id: idOf(700),
        conversationId: DRAFT,
        role: 'user',
        text: 'hi',
        status: 'complete',
        createdAt: T0,
      },
      T0,
    );
    const h = mount(r);
    expect(h.result.current.status).toBe('loading');
    await ready(h);
    expect(h.result.current.entries.map((e) => e.text)).toEqual(['hi']);
    expect(h.result.current.route).toBe('route:x');
    h.rerender({ id: idOf(501) });
    await ready(h);
    expect(h.result.current.entries).toEqual([]);
    expect(h.result.current.route).toBe('frapto/auto');
  });

  it('a store that cannot be read is a failed load with a fixed code, and reload tries again', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    store.failing.set('list', 'io');
    const h = mount(r);
    await waitFor(() => expect(h.result.current.status).toBe('failed'));
    expect(h.result.current.error).toEqual({ code: 'io' });
    store.failing.delete('list');
    act(() => h.result.current.reload());
    await ready(h);
    expect(h.result.current.error).toBeNull();
  });

  it('does not send before the conversation has loaded', async () => {
    const r = rig();
    script(r, [text('x'), done()]);
    const h = mount(r);
    let ok: boolean | undefined;
    await act(async () => {
      ok = await h.result.current.send('early');
    });
    expect(ok).toBe(false);
    expect(r.requests).toHaveLength(0);
  });

  it('the list is told to read again (version) when something was written', async () => {
    const r = rig();
    script(r, [text('x'), done()]);
    const h = mount(r);
    await ready(h);
    const v0 = h.result.current.version;
    await sendAndSettle(h, 'q');
    expect(h.result.current.version).toBeGreaterThan(v0);
  });
});

describe('useChatSession: the route', () => {
  it('a route stored while the first line names the conversation does not undo the title', async () => {
    const store = new FlakyStore();
    await store.inner.create({ id: DRAFT, title: '', route: 'frapto/auto' }, T0);
    const r = rig(store);
    script(r, [text('ok'), done()]);
    const h = mount(r);
    await ready(h);
    const release = store.hold('setRoute');
    let routed: Promise<void> | undefined;
    act(() => {
      routed = h.result.current.setRoute('route:fast');
    });
    await sendAndSettle(h, 'Name this chat');
    expect(h.result.current.conversation?.title).toBe('Name this chat');
    await act(async () => {
      release();
      await routed;
    });
    expect(h.result.current.conversation).toMatchObject({
      title: 'Name this chat',
      route: 'route:fast',
    });
  });
});

describe('entryStatusOf', () => {
  it('keeps the status of a turn that ended, and says unknown for one that did not', () => {
    for (const s of ['complete', 'partial', 'stopped', 'unknown', 'failed'] as const)
      expect(entryStatusOf(s)).toBe(s);
    for (const s of ['idle', 'waiting', 'streaming'] as const)
      expect(entryStatusOf(s)).toBe('unknown');
  });
});

describe('useChatSession: blank lines', () => {
  it('a line of blank space is refused before anything is stored or started', async () => {
    const store = new FlakyStore();
    const r = rig(store);
    const b = script(r, [text('x'), done()]);
    const h = mount(r);
    await ready(h);
    const before = store.calls.length;
    let ok: boolean | undefined;
    await act(async () => {
      ok = await h.result.current.send(' \n\t  \n');
    });
    expect(ok).toBe(false);
    expect(store.calls).toHaveLength(before);
    expect(b.calls).toBe(0);
    expect(h.result.current.busy).toBe(false);
    // And the lock was not taken: a real line goes through.
    expect(await sendAndSettle(h, 'real')).toBe(true);
  });
});

describe('titleFrom', () => {
  it('takes the first non-blank line, collapses spaces, and drops what a title may not hold', () => {
    expect(titleFrom('\n\n  Hello\tworld  \nsecond')).toBe('Hello world');
    expect(titleFrom('a\u202Eb\u0007c\u0085d')).toBe('a b c d');
    expect(titleFrom('   ')).toBe('');
  });
  it('cuts at 120 code points without splitting a pair', () => {
    const t = titleFrom('😀'.repeat(130));
    expect(Array.from(t)).toHaveLength(120);
    expect(t.endsWith('😀')).toBe(true);
  });
  it('makes a lone surrogate well formed', () => {
    expect(titleFrom('a\ud800b')).toBe('a\ufffdb');
  });
});
