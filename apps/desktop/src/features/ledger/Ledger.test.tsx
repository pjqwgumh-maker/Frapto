// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import type { TurnState } from '../../chat/turn';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import type { Entry } from '../../store/types';
import { Ledger } from './Ledger';
import { CONV, MINUTE, NOW, entry, setLang, spoken, turn, updates } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

afterEach(() => {
  document.body.innerHTML = '';
});

interface Props {
  entries: readonly Entry[];
  live?: TurnState | undefined;
  now?: () => number;
}

const ui = (p: Props) => (
  <Ledger entries={p.entries} live={p.live} now={p.now ?? (() => NOW)} timeZone="UTC" />
);
const show = (p: Props) => render(ui(p));

const words = (root: HTMLElement) =>
  [...root.querySelectorAll('.fd-cord__word')].map((e) => e.textContent);

const PAIR = [entry(1, 'user', 'Summarise the diff.'), entry(2, 'answer', 'Three changes.')];

describe('Ledger: entries', () => {
  it('shows each entry as an article with its speaker word and time, oldest first', () => {
    const { container } = show({ entries: PAIR });
    const [user, answer] = screen.getAllByRole('article');
    expect(within(user!).getByText(en['entry.you'])).toBeTruthy();
    expect(within(answer!).getByText(en['entry.answer'])).toBeTruthy();
    expect(user!.textContent).toContain('Summarise the diff.');
    expect(answer!.textContent).toContain('Three changes.');
    // 11:41 and 11:42 UTC: times of day, in Mono.
    expect([...container.querySelectorAll('.fd-entry__time')].map((e) => e.textContent)).toEqual([
      '11:41',
      '11:42',
    ]);
    expect(container.querySelector('.fd-entry__time')!.classList.contains('fr-mono')).toBe(true);
  });

  it('an entry of another day also says which day', () => {
    const old = entry(1, 'user', 'Old one.', 'complete', { createdAt: NOW - 3 * 24 * 60 * MINUTE });
    const { container } = show({ entries: [old, entry(2, 'answer', 'Today.')] });
    const [a, b] = [...container.querySelectorAll('.fd-entry__time')].map((e) => e.textContent);
    expect(a).toBe('Dec 30 12:00');
    expect(b).toBe('11:42');
  });

  it('is in Japanese when the language is Japanese', async () => {
    await setLang('ja');
    const { container } = show({ entries: PAIR });
    const [user, answer] = screen.getAllByRole('article');
    expect(within(user!).getByText(ja['entry.you'])).toBeTruthy();
    expect(within(answer!).getByText(ja['entry.answer'])).toBeTruthy();
    expect(words(container)).toEqual([ja['cord.complete']]);
    expect(screen.getByRole('region', { name: ja['ledger.label'] })).toBeTruthy();
  });

  it('an empty ledger says so', () => {
    show({ entries: [] });
    expect(screen.getByText(en['ledger.empty'])).toBeTruthy();
    expect(screen.queryAllByRole('article')).toHaveLength(0);
  });

  it('user and answer text start at the same left edge', () => {
    const { container } = show({ entries: PAIR });
    const [u, a] = [...container.querySelectorAll<HTMLElement>('.fd-entry')];
    const frame = (e: HTMLElement) =>
      ['', '.fd-entry__margin', '.fd-entry__col', '.fd-entry__body'].map((s) =>
        s ? e.querySelector(s)?.className : e.className,
      );
    expect(frame(u!)).toEqual(frame(a!));
    for (const e of container.querySelectorAll('*')) expect(e.getAttribute('style')).toBeNull();
    // No wrapper of either text that one of them has and the other lacks.
    const depth = (e: Element) => {
      let n = 0;
      for (let p: Element | null = e; p && p !== container; p = p.parentElement) n++;
      return n;
    };
    expect(depth(u!.querySelector('.fd-entry__body')!)).toBe(
      depth(a!.querySelector('.fd-entry__body')!),
    );
  });

  it('answer text is operator ink and user text is bakelite: the model text is in the body, the app words are not', () => {
    const stamped = entry(2, 'answer', 'Model words.', 'partial', { stamp: { route: 'fast' } });
    const { container } = show({ entries: [entry(1, 'user', 'My words.'), stamped] });
    const [u, a] = [...container.querySelectorAll<HTMLElement>('.fd-entry')];
    expect(u!.dataset['role']).toBe('user');
    expect(a!.dataset['role']).toBe('answer');
    const body = (e: HTMLElement) => e.querySelector('.fd-entry__body')!;
    expect(body(a!).textContent).toBe('Model words.');
    expect(body(u!).textContent).toBe('My words.');
    // The stamp, the notes and the cord word are the app's: outside the body, so outside the model's ink.
    expect(a!.querySelector('.fd-stamp')).not.toBeNull();
    expect(a!.querySelector('.fd-note')).not.toBeNull();
    for (const sel of ['.fd-stamp', '.fd-note', '.fd-cord', '.fd-entry__speaker'])
      expect(body(a!).querySelector(sel), sel).toBeNull();
  });
});

describe('Ledger: the cord', () => {
  const state = (status: Entry['status'], text = 'x') => [
    entry(1, 'user', 'q'),
    entry(2, 'answer', text, status),
  ];
  const shapeOf = (root: HTMLElement) =>
    root.querySelector<HTMLElement>('.fd-cord')!.getAttribute('data-shape');

  it('cord shows flowing while streaming, solid when complete, cut when partial or stopped, unknown when unknown', () => {
    const shapes = (live: TurnState, entries: Entry[] = [entry(1, 'user', 'q')]) => {
      const { container, unmount } = show({ entries, live });
      const s = shapeOf(container);
      unmount();
      return s;
    };
    expect(shapes(turn({ status: 'waiting' }))).toBe('flowing');
    expect(shapes(turn({ status: 'streaming', text: 'abc' }))).toBe('flowing');
    expect(shapes(turn({ status: 'complete', text: 'abc' }))).toBe('solid');
    expect(shapes(turn({ status: 'partial', text: 'abc' }))).toBe('cut');
    expect(shapes(turn({ status: 'stopped', text: 'abc' }))).toBe('cut');
    expect(shapes(turn({ status: 'failed' }))).toBe('cut');
    expect(shapes(turn({ status: 'unknown' }))).toBe('unknown');
    // A stored pending row is flowing only while a live turn is writing it.
    expect(shapes(turn({ status: 'waiting' }), state('pending', ''))).toBe('flowing');
    // And the same from what is stored.
    for (const [status, shape] of [
      ['pending', 'unknown'], // stored as pending, and nobody is waiting for it
      ['complete', 'solid'],
      ['partial', 'cut'],
      ['stopped', 'cut'],
      ['failed', 'cut'],
      ['unknown', 'unknown'],
    ] as const) {
      const { container, unmount } = show({ entries: state(status) });
      expect(shapeOf(container), status).toBe(shape);
      unmount();
    }
  });

  it('each cord state has its word next to it, in both languages', async () => {
    const all = ['pending', 'complete', 'partial', 'stopped', 'failed', 'unknown'] as const;
    for (const lang of ['en', 'ja'] as const) {
      await setLang(lang);
      const dict = lang === 'en' ? en : ja;
      const expected = {
        pending: dict['cord.unknown'], // stored as pending with no live turn: the outcome is not known
        complete: dict['cord.complete'],
        partial: dict['cord.partial'],
        stopped: dict['cord.stopped'],
        failed: dict['cord.failed'],
        unknown: dict['cord.unknown'],
      };
      for (const status of all) {
        const { container, unmount } = show({ entries: state(status) });
        expect(words(container), `${lang} ${status}`).toEqual([expected[status]]);
        // The word is beside the line: in the same element, not somewhere else in the page.
        const cord = container.querySelector('.fd-cord')!;
        expect(cord.querySelector('.fd-cord__word')!.textContent).toBe(expected[status]);
        expect(cord.querySelector('.fd-cord__word')!.textContent).not.toBe('');
        unmount();
      }
    }
  });

  it('the user entry has no cord', () => {
    const { container } = show({ entries: PAIR });
    expect(container.querySelectorAll('.fd-cord')).toHaveLength(1);
    expect(container.querySelector('.fd-entry[data-role="user"] .fd-cord')).toBeNull();
  });
});

describe('Ledger: what is said under an answer', () => {
  const one = (status: Entry['status'], over: Partial<Entry> = {}) => [
    entry(1, 'user', 'q'),
    entry(2, 'answer', status === 'failed' ? '' : 'some text', status, over),
  ];
  const notes = (root: HTMLElement) =>
    [...root.querySelectorAll('.fd-note:not(.fd-note--elapsed)')].map((n) => n.textContent);

  it('partial and stopped answers say they are not sent as context', () => {
    for (const status of ['partial', 'stopped'] as const) {
      const { container, unmount } = show({ entries: one(status) });
      expect(notes(container), status).toContain(en['entry.notContext']);
      unmount();
    }
    const { container } = show({ entries: one('complete') });
    expect(notes(container)).toEqual([]);
  });

  it('an unknown or failed answer is not sent as context either', () => {
    for (const status of ['unknown', 'failed'] as const) {
      const { container, unmount } = show({ entries: one(status) });
      expect(notes(container), status).toContain(en['entry.notContext']);
      unmount();
    }
  });

  it('a running answer says nothing about context (it is not finished)', () => {
    const { container } = show({
      entries: one('pending'),
      live: turn({ status: 'waiting' }),
    });
    expect(notes(container)).toEqual([]);
  });

  it('a stored pending answer with no live turn is not shown as running: its outcome is unknown', () => {
    const { container } = show({ entries: one('pending') });
    const cord = container.querySelector('.fd-cord')!;
    expect(cord.getAttribute('data-shape')).toBe('unknown');
    expect(cord.querySelector('.fd-cord__word')!.textContent).toBe(en['cord.unknown']);
    expect(notes(container)).toContain(en['error.unknown_outcome']);
    expect(notes(container)).toContain(en['entry.notContext']);
    expect(container.querySelector('.fd-note--elapsed')).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    // An idle live turn changes nothing about it.
    const view = show({ entries: one('pending'), live: turn({ status: 'idle' }) });
    expect(view.container.querySelector('.fd-cord')!.getAttribute('data-shape')).toBe('unknown');
  });

  it('an unknown-outcome answer says the relay may have completed the request', () => {
    const { container } = show({ entries: one('unknown') });
    expect(notes(container)).toContain(en['error.unknown_outcome']);
    expect(en['error.unknown_outcome']).toMatch(/may have been handled, and billed/);
    expect(en['error.unknown_outcome']).toMatch(/not sent again automatically/);
  });

  it('a stopped answer says that stopping only ended the wait', () => {
    const { container } = show({ entries: one('stopped') });
    expect(notes(container)).toContain(en['entry.stoppedNote']);
    expect(en['entry.stoppedNote']).toMatch(/only stopped the waiting/);
    expect(en['entry.stoppedNote']).toMatch(/billed/);
  });

  it('the live error code is said with a fixed sentence, never a message', () => {
    const { container } = show({
      entries: [entry(1, 'user', 'q'), entry(2, 'answer', '', 'pending')],
      live: turn({ status: 'unknown', errorCode: 'timeout' }),
    });
    expect(notes(container)).toEqual([
      en['error.timeout'],
      en['error.unknown_outcome'],
      en['entry.notContext'],
    ]);
  });

  it('an error code that is not one of ours reads as "unexpected", never as itself', () => {
    const { container } = show({
      entries: [entry(1, 'user', 'q')],
      live: turn({ status: 'failed', errorCode: '<b>constructor</b>' as never }),
    });
    expect(notes(container)[0]).toBe(en['error.unexpected']);
    expect(container.textContent).not.toContain('constructor');
  });

  it('a failed answer with no code still says what happened', () => {
    const { container } = show({ entries: one('failed') });
    expect(notes(container)).toEqual([en['entry.failedNote'], en['entry.notContext']]);
  });

  it('an answer cut at the size limit says so, instead of "too long for this route"', () => {
    const { container } = show({
      entries: [entry(1, 'user', 'q')],
      live: turn({ status: 'partial', text: 'abc', truncated: true, errorCode: 'too_large' }),
    });
    expect(notes(container)).toEqual([en['entry.truncated'], en['entry.notContext']]);
  });

  it('stamp appears only after the answer has meta and uses fixed fallback wording', () => {
    const pending = [entry(1, 'user', 'q')];
    const view = show({ entries: pending, live: turn({ status: 'waiting' }) });
    expect(view.container.querySelector('.fd-stamp')).toBeNull();
    view.rerender(
      ui({
        entries: pending,
        live: turn({
          status: 'streaming',
          text: 'Hi',
          stamp: {
            route: 'fast',
            target: 'openai/gpt-4o-mini',
            attempts: 2,
            // Not from the closed set: it must read as "other", and never be shown as written.
            fallbackReason: '<img src=x onerror=alert(1)>' as never,
          },
        }),
      }),
    );
    const stamp = view.container.querySelector('.fd-stamp')!;
    expect(stamp.textContent).toContain('fast');
    expect(stamp.textContent).toContain('openai/gpt-4o-mini');
    expect(stamp.textContent).toContain(en['stamp.attemptsMany'].replace('{{count, number}}', '2'));
    expect(stamp.textContent).toContain(en['fallback.other']);
    expect(view.container.innerHTML).not.toContain('onerror');
    expect(stamp.querySelector('.fr-mono')).not.toBeNull();
    // The stamp is the app's line: outside the body that takes the model's ink.
    expect(stamp.closest('.fd-entry__body')).toBeNull();
  });

  it('a stored stamp is shown, a hostile name in it is not', () => {
    const { container } = show({
      entries: [
        entry(1, 'user', 'q'),
        entry(2, 'answer', 'a', 'complete', {
          stamp: { route: 'fast', target: '<script>alert(1)</script>', attempts: 1 },
        }),
      ],
    });
    const stamp = container.querySelector('.fd-stamp')!;
    expect(stamp.textContent).toContain('fast');
    expect(container.innerHTML).not.toContain('<script>');
    expect(stamp.textContent).not.toContain('alert');
  });

  it('a complete answer with no stamp shows no stamp', () => {
    const { container } = show({ entries: PAIR });
    expect(container.querySelector('.fd-stamp')).toBeNull();
  });
});

describe('Ledger: the live turn', () => {
  const asked = [entry(1, 'user', 'q')];

  it('a running turn shows on the stored pending answer; nothing is added', () => {
    const entries = [...asked, entry(2, 'answer', '', 'pending')];
    const { container } = show({ entries, live: turn({ status: 'streaming', text: 'Hello' }) });
    expect(container.querySelectorAll('.fd-entry')).toHaveLength(2);
    expect(container.querySelectorAll('.fd-entry')[1]!.textContent).toContain('Hello');
    expect(words(container)).toEqual([en['cord.streaming']]);
  });

  it('with no stored answer yet, a running turn is its own entry after the question', () => {
    const { container } = show({ entries: asked, live: turn({ status: 'waiting' }) });
    const all = container.querySelectorAll('.fd-entry');
    expect(all).toHaveLength(2);
    expect(all[1]!.getAttribute('data-role')).toBe('answer');
    expect(words(container)).toEqual([en['cord.waiting']]);
  });

  it('an idle turn adds nothing', () => {
    const { container } = show({ entries: asked, live: turn({ status: 'idle' }) });
    expect(container.querySelectorAll('.fd-entry')).toHaveLength(1);
  });

  it('a finished turn is not shown twice once its answer is stored', () => {
    const entries = [...asked, entry(2, 'answer', 'Done.', 'complete')];
    const { container } = show({ entries, live: turn({ status: 'complete', text: 'Done.' }) });
    expect(container.querySelectorAll('.fd-entry')).toHaveLength(2);
    // ... but what only the live turn knows is kept on it while it still matches.
    const cut = [...asked, entry(2, 'answer', 'abc', 'partial')];
    const v = show({
      entries: cut,
      live: turn({ status: 'partial', text: 'abc', errorCode: 'interrupted' }),
    });
    expect(v.container.textContent).toContain(en['error.interrupted']);
    // A live turn of another kind does not put its note on an answer it does not describe.
    const w = show({
      entries: [...asked, entry(2, 'answer', 'ok', 'complete')],
      live: turn({ status: 'unknown', errorCode: 'timeout' }),
    });
    expect(w.container.textContent).not.toContain(en['error.timeout']);
  });

  it('shows elapsed seconds from the injected clock while the answer is running, and not after', () => {
    const entries = [...asked, entry(2, 'answer', '', 'pending', { createdAt: NOW - 7_400 })];
    const view = show({ entries, live: turn({ status: 'waiting' }) });
    const el = () => view.container.querySelector('.fd-elapsed');
    expect(el()!.textContent).toBe('7 s');
    expect(el()!.classList.contains('fr-mono')).toBe(true);
    view.rerender(ui({ entries, live: turn({ status: 'complete', text: 'x' }) }));
    expect(el()).toBeNull();
  });

  it('the time of a live entry that is not stored yet does not change while it streams', () => {
    let clock = NOW;
    const props = (text: string): Props => ({
      entries: asked,
      live: turn({ text }),
      now: () => clock,
    });
    const view = show(props('a'));
    const time = () => [...view.container.querySelectorAll('.fd-entry__time')].at(-1)!.textContent;
    const first = time();
    clock += 45 * MINUTE;
    view.rerender(ui(props('ab')));
    expect(time()).toBe(first);
  });
});

describe('Ledger: single live region', () => {
  const asked = [entry(1, 'user', 'q')];

  it('the ledger is a single live region only for the answer status, never for each streamed chunk', async () => {
    const view = show({ entries: asked, live: turn({ status: 'waiting' }) });
    expect(await spoken()).toBe(en['ledger.said.waiting'] + '.');
    expect(updates()).toBe(1);

    const chunks = Array.from({ length: 40 }, (_, i) => `secretword${i} `);
    let text = '';
    for (const c of chunks) {
      text += c;
      view.rerender(ui({ entries: asked, live: turn({ status: 'streaming', text }) }));
    }
    expect(await spoken()).toBe(en['ledger.said.streaming'] + '.');
    expect(updates()).toBe(2); // once for "answering", not once per chunk
    expect(currentSpoken()).not.toContain('secretword');

    view.rerender(ui({ entries: asked, live: turn({ status: 'complete', text }) }));
    expect(await spoken()).toBe(en['ledger.said.complete'] + '.');
    expect(updates()).toBe(3);
    expect(currentSpoken()).not.toContain('secretword');

    // The ledger itself has no live region of its own: the one region is the announcer's.
    expect(
      view.container.querySelectorAll('[aria-live],[role="status"],[role="alert"],[role="log"]'),
    ).toHaveLength(0);
    expect(document.querySelectorAll('[data-announcer]')).toHaveLength(1);
  });

  it('says once how a turn ended, with the fixed sentence of its error', async () => {
    const view = show({ entries: asked, live: turn({ status: 'waiting' }) });
    view.rerender(ui({ entries: asked, live: turn({ status: 'unknown', errorCode: 'timeout' }) }));
    expect(await spoken()).toBe(`${en['ledger.said.unknown']}. ${en['error.timeout']}`);
    view.rerender(ui({ entries: asked, live: turn({ status: 'stopped', text: 'xx' }) }));
    expect(await spoken()).toBe(en['ledger.said.stopped'] + '.');
    view.rerender(
      ui({
        entries: asked,
        live: turn({ status: 'partial', text: 'xx', errorCode: 'interrupted' }),
      }),
    );
    expect(await spoken()).toBe(`${en['ledger.said.partial']}. ${en['error.interrupted']}`);
    view.rerender(ui({ entries: asked, live: turn({ status: 'failed', errorCode: 'auth' }) }));
    expect(await spoken()).toBe(`${en['ledger.said.failed']}. ${en['error.auth']}`);
  });

  it('says nothing for a conversation that was only opened, and withdraws when the turn is cleared', async () => {
    const view = show({ entries: PAIR });
    expect(await spoken()).toBe('');
    view.rerender(ui({ entries: asked, live: turn({ status: 'waiting' }) }));
    expect(await spoken()).not.toBe('');
    view.rerender(ui({ entries: PAIR, live: undefined }));
    expect(await spoken()).toBe('');
  });

  it('says it in Japanese when the language is Japanese', async () => {
    await setLang('ja');
    show({ entries: asked, live: turn({ status: 'complete', text: 'x' }) });
    expect(await spoken()).toBe(ja['ledger.said.complete'] + '。');
  });

  it('marks the region busy while an answer is coming in', () => {
    const view = show({ entries: asked, live: turn({ status: 'streaming', text: 'a' }) });
    const region = screen.getByRole('region', { name: en['ledger.label'] });
    expect(region.getAttribute('aria-busy')).toBe('true');
    view.rerender(ui({ entries: asked, live: turn({ status: 'complete', text: 'a' }) }));
    expect(region.getAttribute('aria-busy')).toBeNull();
  });
});

function currentSpoken(): string {
  return document.querySelector('[data-announcer]')?.textContent ?? '';
}

describe('Ledger: context line', () => {
  const big = (n: number, q: string, len: number) => [
    entry(n, 'user', q),
    entry(n + 1, 'answer', 'a'.repeat(len)),
  ];

  it('the older-context line appears when context was trimmed', () => {
    // 30,002 + 20,002 + 5,002 characters: the newest two fit in 48,000, the oldest does not.
    const entries = [
      ...big(1, 'first', 30_000),
      ...big(3, 'second', 20_000),
      ...big(5, 'third', 5_000),
    ];
    const { container } = show({ entries });
    const line = screen.getByText(en['ledger.olderNotSent']);
    const articles = [...container.querySelectorAll('.fd-entry')];
    const before = articles.findIndex(
      (a) => line.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(articles[before]!.textContent).toContain('second'); // directly above the first entry that is sent
    expect(articles[before - 1]!.textContent).toContain('a'.repeat(10)); // after the unsent answer
    expect(container.querySelectorAll('.fd-ledger__trim')).toHaveLength(1);
  });

  it('no line when everything fits', () => {
    show({ entries: [...big(1, 'first', 1_000), ...big(3, 'second', 2_000)] });
    expect(screen.queryByText(en['ledger.olderNotSent'])).toBeNull();
  });

  it('an exchange that was not complete does not count against the limit, and cannot make the line appear', () => {
    const cut = [entry(1, 'user', 'q1'), entry(2, 'answer', 'z'.repeat(60_000), 'partial')];
    show({ entries: [...cut, ...big(3, 'second', 1_000)] });
    expect(screen.queryByText(en['ledger.olderNotSent'])).toBeNull();
  });

  it('is in Japanese when the language is', async () => {
    await setLang('ja');
    const entries = [
      ...big(1, 'first', 30_000),
      ...big(3, 'second', 20_000),
      ...big(5, 'third', 5_000),
    ];
    show({ entries });
    expect(screen.getByText(ja['ledger.olderNotSent'])).toBeTruthy();
  });
});

describe('Ledger: untrusted text', () => {
  it('user and answer text are shown as text, whatever they contain', () => {
    const evil = '<img src=x onerror=alert(1)> [l](http://evil.example) <script>alert(2)</script>';
    const { container } = show({
      entries: [entry(1, 'user', evil), entry(2, 'answer', evil + '\n\n- ' + evil)],
    });
    for (const tag of ['a', 'img', 'script', 'iframe'])
      expect(container.querySelectorAll(tag), tag).toHaveLength(0);
    expect(container.textContent).toContain(evil);
    expect(container.innerHTML).not.toMatch(/<(img|script|iframe|a)[ >]/);
  });

  it('is safe by itself: stored text with escape sequences and bidi overrides is cleaned on the way out', () => {
    const dirty = 'ok \u001b[31mred\u001b[0m \u202Eabc\u2069 \u0007\u009b';
    const { container } = show({
      entries: [entry(1, 'user', dirty), entry(2, 'answer', dirty, 'partial')],
    });
    expect(container.textContent).not.toMatch(/[\u001b\u0007\u009b\u202a-\u202e\u2066-\u2069]/);
    expect(container.textContent).toContain('ok red abc');
  });

  it('the text of the user keeps its line breaks and indentation', () => {
    const { container } = show({ entries: [entry(1, 'user', 'line one\n  indented\nline three')] });
    const body = container.querySelector('.fd-entry__body')!;
    expect(body.textContent).toBe('line one\n  indented\nline three');
  });

  it('a 256 KiB answer and a 32,000-character unbroken line render', () => {
    const { container } = show({
      entries: [
        entry(1, 'user', 'W'.repeat(32_000)),
        entry(2, 'answer', 'Z'.repeat(262_144), 'partial'),
      ],
    });
    expect(container.textContent!.length).toBeGreaterThan(290_000);
  });
});

describe('Ledger: following the end', () => {
  // jsdom has no layout; give the scroller a height by hand.
  const state = { top: 0, height: 1000, client: 400 };
  const proto = Element.prototype;
  const saved = {
    scrollHeight: Object.getOwnPropertyDescriptor(proto, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(proto, 'clientHeight'),
    scrollTop: Object.getOwnPropertyDescriptor(proto, 'scrollTop'),
  };
  beforeEach(() => {
    state.top = 0;
    state.height = 1000;
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => state.height });
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => state.client });
    Object.defineProperty(proto, 'scrollTop', {
      configurable: true,
      get: () => state.top,
      set: (v: number) => {
        state.top = v;
      },
    });
  });
  afterEach(() => {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(proto, k, d);
      else delete (proto as unknown as Record<string, unknown>)[k];
    }
  });

  const scroll = (top: number) => {
    const region = screen.getByRole('region', { name: en['ledger.label'] });
    state.top = top;
    act(() => {
      region.dispatchEvent(new Event('scroll'));
    });
  };

  it('opens at the end and follows the answer while the reader is at the end', () => {
    const asked = [entry(1, 'user', 'q')];
    const view = show({ entries: asked, live: turn({ status: 'streaming', text: 'a' }) });
    expect(state.top).toBe(1000);
    state.height = 1400;
    view.rerender(ui({ entries: asked, live: turn({ text: 'ab' }) }));
    expect(state.top).toBe(1400);
  });

  it('does not pull the reader back down after they scrolled up to read', () => {
    const asked = [entry(1, 'user', 'q')];
    const view = show({ entries: asked, live: turn({ status: 'streaming', text: 'a' }) });
    scroll(100);
    state.height = 1400;
    view.rerender(ui({ entries: asked, live: turn({ text: 'ab' }) }));
    expect(state.top).toBe(100);
    // Back at the end: following again.
    scroll(1000);
    state.height = 1800;
    view.rerender(ui({ entries: asked, live: turn({ text: 'abc' }) }));
    expect(state.top).toBe(1800);
  });

  it('sending a message brings a reader who had scrolled up back to the end', () => {
    const before = [entry(1, 'user', 'q'), entry(2, 'answer', 'a', 'complete')];
    const view = show({ entries: before });
    scroll(100);
    state.height = 1200;
    view.rerender(ui({ entries: before }));
    expect(state.top).toBe(100); // still reading
    state.height = 1500;
    view.rerender(ui({ entries: [...before, entry(3, 'user', 'next')] }));
    expect(state.top).toBe(1500);
  });

  it('a different conversation opens at its end', () => {
    const view = show({ entries: PAIR });
    scroll(0);
    const other = [
      entry(1, 'user', 'other', 'complete', { id: '00000000-0000-4000-8000-00000000ffff' }),
    ];
    view.rerender(ui({ entries: other }));
    expect(state.top).toBe(1000);
  });

  it('can be scrolled from the keyboard', () => {
    show({ entries: PAIR });
    expect(screen.getByRole('region', { name: en['ledger.label'] }).getAttribute('tabindex')).toBe(
      '0',
    );
  });
});

void CONV;
