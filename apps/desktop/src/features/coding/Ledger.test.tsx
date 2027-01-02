// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import type { SendState, TranscriptView, TurnView } from '../../coding/reducer';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { spoken } from '../ledger/testkit';
import { Ledger } from './Ledger';
import { DIFF, tool, turn } from './testkit.ledger';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

async function lang(l: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(l);
  });
}
beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await lang('en');
});

const idle = (sendId: string | undefined): SendState => ({ phase: 'idle', sendId });
const active = (sendId: string): SendState => ({ phase: 'active', sendId });

function draw(
  turns: TurnView[],
  send: SendState,
  requests: Record<string, string> = {},
  over: Partial<Parameters<typeof Ledger>[0]> = {},
) {
  const props = { turns, send, requests: new Map(Object.entries(requests)), ...over };
  const r = render(<Ledger {...props} />);
  return {
    ...r,
    again: (t: TurnView[], s: SendState, q = requests, o = over) =>
      r.rerender(<Ledger {...{ turns: t, send: s, requests: new Map(Object.entries(q)), ...o }} />),
  };
}

const articles = (c: HTMLElement) => [...c.querySelectorAll('article')];
const cordOf = (e: Element) => e.querySelector('.fd-cord') as HTMLElement | null;

describe('Ledger: one turn is a request, the work, and the answer, in that order', () => {
  it("draws the person's request, then each action, then the answer", () => {
    const t = turn({
      status: 'complete',
      stopReason: 'complete',
      text: 'I fixed the heading.',
      tools: [
        tool({
          toolCallId: 'c1',
          tool: 'read_file',
          phase: 'completed',
          isError: false,
          preview: 'x',
        }),
        tool({
          toolCallId: 'c2',
          approval: 'approved',
          phase: 'completed',
          isError: false,
          preview: 'ok',
        }),
      ],
    });
    const { container } = draw([t], idle('send_1'), { send_1: 'Fix the heading in README' });
    const a = articles(container);
    expect(a).toHaveLength(4);
    expect(a[0]!.textContent).toContain('Fix the heading in README');
    expect(a[0]!.textContent).toContain(EN['entry.you']!);
    expect(a[1]!.textContent).toContain(EN['coding.tool.read_file']!);
    expect(a[2]!.textContent).toContain(EN['coding.tool.edit_file']!);
    expect(a[3]!.textContent).toContain('I fixed the heading.');
    // the actions are numbered in order
    expect(a[1]!.textContent).toContain('Action 1');
    expect(a[2]!.textContent).toContain('Action 2');
  });

  it("the model's words are in the answer and the fixed sentences are not: the ink is only on the answer text", () => {
    const { container } = draw(
      [turn({ status: 'complete', stopReason: 'complete', text: 'All done.' })],
      idle('send_1'),
      { send_1: 'hi' },
    );
    const answer = container.querySelector('.fd-entry[data-role="answer"]') as HTMLElement;
    expect(answer.querySelector('.fd-entry__body')?.textContent).toBe('All done.');
    expect(
      within(answer).getByText(EN['coding.stop.complete']!).closest('.fd-entry__body'),
    ).toBeNull();
  });

  it("the person's text is shown as typed and as text", () => {
    const { container } = draw([turn()], active('send_1'), {
      send_1: '<b>fix</b> [a](javascript:alert(1)) \u202Eevil',
    });
    expect(container.querySelector('b, a, img')).toBeNull();
    expect(container.textContent).toContain('<b>fix</b> [a](javascript:alert(1))');
    expect(container.textContent).not.toContain('\u202E');
  });

  it('a turn whose request text is not known draws no request entry, and nothing breaks', () => {
    const { container } = draw([turn({ status: 'complete', text: 'a' })], idle('send_1'), {});
    expect(articles(container)).toHaveLength(1);
  });

  it('the answer is not read as Markdown: no link, no image, no heading is made', () => {
    const { container } = draw(
      [
        turn({
          status: 'complete',
          stopReason: 'complete',
          text: '# Title\n[open](javascript:alert(1)) ![x](http://x.invalid/a.png) <a href="http://x.invalid">y</a>',
        }),
      ],
      idle('send_1'),
      { send_1: 'q' },
    );
    expect(container.querySelector('a, img, h1, h2, iframe, script')).toBeNull();
    expect(container.textContent).toContain('[open](javascript:alert(1))');
  });
});

describe('Ledger: how a turn ends is said honestly', () => {
  const cordWord = (c: HTMLElement) => c.querySelector('.fd-cord__word')!.textContent;
  const answerOf = (c: HTMLElement) =>
    c.querySelector('.fd-entry[data-role="answer"]') as HTMLElement;

  it('running: the line flows and the word is "Working"', () => {
    const { container } = draw([turn({ status: 'running' })], active('send_1'), { send_1: 'q' });
    const c = cordOf(answerOf(container))!;
    expect(c.getAttribute('data-shape')).toBe('flowing');
    expect(cordWord(answerOf(container))).toBe(EN['coding.cord.working']);
    expect(container.querySelector('.fd-cl')?.getAttribute('aria-busy')).toBe('true');
  });

  it('running in Japanese says 作業中', async () => {
    await lang('ja');
    const { container } = draw([turn({ status: 'running' })], active('send_1'), { send_1: 'q' });
    expect(cordWord(answerOf(container))).toBe('作業中');
  });

  it('unknown: says the result is unknown and files may have changed, the line is the unknown one, and there is no word of completion', () => {
    const { container } = draw(
      [
        turn({
          status: 'unknown',
          outcomeUnknown: true,
          error: 'connection_closed',
          text: 'Partial',
          tools: [tool({ phase: 'unknown', approval: 'approved' })],
        }),
      ],
      idle('send_1'),
      { send_1: 'q' },
    );
    const ans = answerOf(container);
    expect(cordOf(ans)!.getAttribute('data-shape')).toBe('unknown');
    expect(cordWord(ans)).toBe(EN['coding.cord.unknown']);
    expect(container.textContent).toContain(EN['coding.ledger.unknown_note']!);
    for (const done of [EN['coding.cord.done']!, EN['coding.stop.complete']!, 'Complete'])
      expect(ans.textContent, done).not.toContain(done);
    expect(container.textContent).not.toContain(EN['coding.stop.complete']!);
  });

  it('unknown in Japanese uses the fixed sentence of the plan', async () => {
    await lang('ja');
    const { container } = draw(
      [turn({ status: 'unknown', outcomeUnknown: true, error: 'connection_closed' })],
      idle('send_1'),
      { send_1: 'q' },
    );
    expect(container.textContent).toContain('結果不明: ファイルが変わっている可能性があります');
    expect(container.textContent).not.toContain('完了');
  });

  it('a turn that lost frames says there may be gaps, also while it runs', () => {
    const { container } = draw([turn({ incomplete: true })], active('send_1'), { send_1: 'q' });
    expect(container.textContent).toContain(EN['coding.ledger.incomplete']!);
  });

  it("error: failed line, the code's sentence, and nothing is resent", () => {
    const { container } = draw(
      [turn({ status: 'error', error: 'relay_network' })],
      idle('send_1'),
      { send_1: 'q' },
    );
    const ans = answerOf(container);
    expect(cordOf(ans)!.getAttribute('data-shape')).toBe('cut');
    expect(cordWord(ans)).toBe(EN['coding.cord.failed']);
    expect(container.textContent).toContain(EN['coding.error.relay_network']!);
    expect(container.textContent).toContain(EN['coding.error.not_retried']!);
  });

  it('stopped by the person is stopped, not failed and not done', () => {
    const { container } = draw([turn({ status: 'aborted' })], idle('send_1'), { send_1: 'q' });
    expect(cordWord(answerOf(container))).toBe(EN['coding.cord.stopped']);
    expect(container.textContent).toContain(EN['coding.stop.aborted']!);
  });

  it('complete: done, with the check-it-yourself sentence', () => {
    const { container } = draw(
      [turn({ status: 'complete', stopReason: 'complete', text: 'ok' })],
      idle('send_1'),
      { send_1: 'q' },
    );
    expect(cordWord(answerOf(container))).toBe(EN['coding.cord.done']);
    expect(container.textContent).toContain(EN['coding.stop.complete']!);
  });

  it("the server's own error text is never shown", () => {
    const t = { ...turn({ status: 'error', error: 'internal' }), message: 'SECRET sk-123' };
    const { container } = draw([t as TurnView], idle('send_1'), { send_1: 'q' });
    expect(container.textContent).not.toContain('SECRET');
  });
});

describe('Ledger: an earlier turn is never the answer of now', () => {
  const two = () => [
    turn({
      sendId: 'a',
      number: 1,
      status: 'complete',
      stopReason: 'complete',
      text: 'Old answer',
    }),
    turn({ sendId: 'b', number: 2, status: 'running' }),
  ];

  it('the turn of the last send is "This request"; the older one is "Earlier request"', () => {
    const { container } = draw(two(), active('b'), { a: 'first', b: 'second' });
    const turns = [...container.querySelectorAll('.fd-cl__turn')];
    expect(turns).toHaveLength(2);
    expect(turns[0]!.getAttribute('data-current')).toBeNull();
    expect(turns[0]!.textContent).toContain(EN['coding.ledger.earlier']!);
    expect(turns[1]!.getAttribute('data-current')).toBe('true');
    expect(turns[1]!.textContent).toContain(EN['coding.ledger.this']!);
    expect(turns[1]!.textContent).not.toContain(EN['coding.ledger.earlier']!);
  });

  it('in the frame right after a send, when the new turn is not in the list yet, no turn is current and the request is shown as being sent', () => {
    const old = two().slice(0, 1);
    const { container } = draw(old, active('c'), { a: 'first', c: 'third' });
    expect(
      container.querySelector('.fd-cl__turn[data-status="complete"][data-current]'),
    ).toBeNull();
    expect(container.querySelector('.fd-cl__turn')!.textContent).toContain(
      EN['coding.ledger.earlier']!,
    );
    expect(screen.getByText(EN['coding.ledger.sending']!)).toBeInTheDocument();
    expect(container.textContent).toContain('third');
  });

  it('when the last turn is over and the screen is idle it is still the current one, and the earlier ones stay earlier', () => {
    const t = [
      two()[0]!,
      { ...two()[1]!, status: 'complete' as const, stopReason: 'complete' as const },
    ];
    const { container } = draw(t, idle('b'), { a: 'x', b: 'y' });
    const turns = [...container.querySelectorAll('.fd-cl__turn')];
    expect(turns.map((x) => x.getAttribute('data-current'))).toEqual([null, 'true']);
  });

  it('with no send yet (a resumed conversation) every turn is earlier', () => {
    const { container } = draw(two().slice(0, 1), idle(undefined), { a: 'x' });
    expect(container.querySelector('.fd-cl__turn[data-current="true"]')).toBeNull();
  });
});

describe('Ledger: the record of an earlier time, and the empty ledger', () => {
  it('a resumed conversation shows its record first, as text', () => {
    const items: TranscriptView[] = [{ kind: 'user', text: 'Earlier question' }];
    const { container } = draw([], idle(undefined), {}, { transcript: items });
    expect(screen.getByText('Earlier question')).toBeInTheDocument();
    expect(container.querySelector('.fd-past')).not.toBeNull();
  });

  it('nothing yet: one sentence that says what to do', () => {
    draw([], idle(undefined));
    expect(screen.getByText(EN['coding.ledger.empty']!)).toBeInTheDocument();
  });

  it('the notes about actions that were not kept are counted', () => {
    draw([turn({ status: 'complete', toolsDropped: 4 })], idle('send_1'), { send_1: 'q' });
    expect(screen.getByText('4 more actions happened and are not shown.')).toBeInTheDocument();
  });
});

describe('Ledger: waiting for a person is handed to the slip of the approval', () => {
  it('the slot is asked only for an action that waits, and the request of that action is the live one', () => {
    const slot = vi.fn(() => <div data-testid="slip" />);
    const t = turn({
      tools: [
        tool({ toolCallId: 'c1', approval: 'pending' }),
        tool({ toolCallId: 'c2', approval: 'approved' }),
      ],
    });
    const requestFor = vi.fn((id: string) => (id === 'c1' ? undefined : undefined));
    draw([t], active('send_1'), { send_1: 'q' }, { pendingSlip: slot as never, requestFor });
    expect(screen.getAllByTestId('slip')).toHaveLength(1);
    expect(requestFor).toHaveBeenCalledWith('c1');
  });
});

describe('Ledger: speech (the slip has no live region; the one announcer says short fixed sentences)', () => {
  it('says the request was sent, then that the answer finished, and never the text of the answer', async () => {
    const r = draw([turn({ status: 'running', text: 'SECRET model words' })], active('send_1'), {
      send_1: 'q',
    });
    expect(await spoken()).toBe(`${EN['coding.announce.turn_started']}.`);
    r.again(
      [turn({ status: 'complete', stopReason: 'complete', text: 'SECRET model words' })],
      idle('send_1'),
    );
    const said = await spoken();
    expect(said).toContain(EN['coding.announce.turn_complete']!);
    expect(said).not.toContain('SECRET');
  });

  it('an unknown turn is announced as unknown, not complete', async () => {
    const r = draw([turn({ status: 'running' })], active('send_1'), { send_1: 'q' });
    r.again(
      [turn({ status: 'unknown', outcomeUnknown: true, error: 'connection_closed' })],
      idle('send_1'),
    );
    const said = await spoken();
    expect(said).toContain(EN['coding.announce.turn_unknown']!);
    expect(said).not.toContain(EN['coding.announce.turn_complete']!);
  });

  it('a request for permission and its withdrawal are announced', async () => {
    const r = draw([turn({ tools: [tool({ approval: 'pending' })] })], active('send_1'), {
      send_1: 'q',
    });
    expect(await spoken()).toContain(EN['coding.announce.approval_asked']!);
    r.again([turn({ tools: [tool({ approval: 'cancelled' })] })], active('send_1'));
    expect(await spoken()).toContain(EN['coding.announce.approval_cancelled']!);
  });

  it('an earlier turn says nothing', async () => {
    draw([turn({ sendId: 'a', status: 'error', error: 'internal' })], idle(undefined), { a: 'q' });
    expect(await spoken()).toBe('');
  });

  it('the ledger has no live region of its own', () => {
    const { container } = draw([turn({ status: 'running' })], active('send_1'), { send_1: 'q' });
    expect(
      container.querySelector('[aria-live], [role="status"], [role="alert"], [role="log"]'),
    ).toBeNull();
  });
});

describe('Ledger: when it goes away, nobody is left waiting', () => {
  it('rejects every waiting approval when it unmounts', () => {
    const approvals = { rejectAll: vi.fn() };
    const r = draw([turn()], active('send_1'), { send_1: 'q' }, { approvals });
    expect(approvals.rejectAll).not.toHaveBeenCalled();
    r.unmount();
    expect(approvals.rejectAll).toHaveBeenCalledTimes(1);
    expect(approvals.rejectAll).toHaveBeenCalledWith('unmounted');
  });

  it('rejects them when the conversation is over', () => {
    const approvals = { rejectAll: vi.fn() };
    const r = draw([turn()], active('send_1'), { send_1: 'q' }, { approvals });
    r.again(
      [turn({ status: 'unknown' })],
      idle('send_1'),
      { send_1: 'q' },
      { approvals, ended: true },
    );
    expect(approvals.rejectAll).toHaveBeenCalledWith('session_closed');
  });

  it('a new approval controller is not confused with the old one: each is told on its own unmount', () => {
    const one = { rejectAll: vi.fn() };
    const two = { rejectAll: vi.fn() };
    const r = draw([turn()], active('send_1'), { send_1: 'q' }, { approvals: one });
    r.again([turn()], active('send_1'), { send_1: 'q' }, { approvals: two });
    expect(one.rejectAll).toHaveBeenCalledWith('unmounted');
    expect(two.rejectAll).not.toHaveBeenCalled();
  });
});

describe('Ledger: a flood of turns, actions and text', () => {
  it('draws what it is given without throwing on odd input', () => {
    const t = turn({
      status: 'complete',
      tools: [tool({ tool: '__proto__' }), tool({ toolCallId: 'c2', tool: '' })],
    });
    expect(() => draw([t], idle('send_1'), { send_1: 'q' })).not.toThrow();
  });

  it('a diff shows in the ledger with the words of the catalogue', () => {
    draw(
      [
        turn({
          tools: [tool({ approval: 'approved', summary: { ...tool().summary, diff: DIFF } })],
        }),
      ],
      active('send_1'),
      { send_1: 'q' },
    );
    expect(screen.getByText('1 line added')).toBeInTheDocument();
  });

  it('Japanese has a word for every line of the entry', async () => {
    await lang('ja');
    const { container } = draw(
      [
        turn({
          status: 'complete',
          stopReason: 'complete',
          text: 'できました',
          tools: [
            tool({
              approval: 'approved',
              phase: 'completed',
              isError: false,
              preview: 'ok',
              summary: { ...tool().summary, diff: DIFF },
            }),
          ],
        }),
      ],
      idle('send_1'),
      { send_1: '見出しを直して' },
    );
    for (const k of [
      'coding.tool.edit_file',
      'coding.work.slip.approved',
      'coding.cord.done',
      'coding.patch.added_one',
    ])
      expect(container.textContent, k).toContain(JA[k]!.replace('{{n}}', '1'));
  });
});
