// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import i18n from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { AssistantPanel, type RoutesState } from './AssistantPanel';
import { baseData, counterRand, makeRedactor, OTHER_SECRET, RELAY_TOKEN } from './context/testkit';
import { SYSTEM_PROMPT } from './reply/prompt';
import type { AssistantErrorCode } from './errors';
import type { AssistantPort } from './port';
import type { PackScope } from './context/pack';
import { useAssistant, type AssistantState } from './useAssistant';

const ROUTES: RoutesState = { status: 'ready', names: ['fast', 'slow'], retry: () => undefined };

const cfg = (config: unknown) => ({
  config,
  etag: 'e',
  activeEtag: 'e',
  valid: true,
  problems: [],
  warnings: [],
});
const reply = (content: string) => ({
  status: 200,
  requestId: 'req_1',
  body: { choices: [{ message: { role: 'assistant', content } }] },
});

function makePort(over: Partial<Record<string, unknown>> = {}) {
  const data = baseData();
  const impl: Record<string, unknown> = {
    getConfig: vi.fn(() => Promise.resolve(cfg(data.config))),
    listRoutes: vi.fn(() => Promise.resolve({ routes: data.routes, etag: 'e' })),
    listProviders: vi.fn(() => Promise.resolve({ providers: data.providers, etag: 'e' })),
    listKeys: vi.fn(() => Promise.resolve({ keys: data.keys })),
    healthDeep: vi.fn(() => Promise.resolve(data.health)),
    listLogs: vi.fn(() => Promise.resolve({ requests: data.logs })),
    getLog: vi.fn(() => Promise.resolve(data.logs[0])),
    simulateRoute: vi.fn(() => Promise.reject(new Error('never'))),
    chat: vi.fn(() => Promise.resolve(reply('Hello there'))),
    ...over,
  };
  return { port: impl as unknown as AssistantPort, impl };
}

type Extra = Partial<{
  routes: RoutesState;
  connected: boolean;
  onRetryConnection: () => void;
  onLeave: () => void;
  onReviewProposal: (toml: string) => void;
  seed: { question: string; scope: PackScope; nonce: number };
}>;

function Harness(p: { port: AssistantPort | null } & Extra) {
  const epoch = useEpoch();
  const [seed, setSeed] = useState(p.seed ?? null);
  const a = useAssistant({
    port: p.port,
    redactor: () => Promise.resolve(makeRedactor()),
    epoch,
    lang: 'en',
    rand: counterRand(),
  });
  return (
    <MemoryRouter>
      <AssistantPanel
        assistant={a}
        routes={p.routes ?? ROUTES}
        connected={p.connected ?? true}
        onRetryConnection={p.onRetryConnection ?? (() => undefined)}
        onLeave={p.onLeave ?? (() => undefined)}
        seed={seed}
        onSeedTaken={() => setSeed(null)}
        {...(p.onReviewProposal ? { onReviewProposal: p.onReviewProposal } : {})}
      />
    </MemoryRouter>
  );
}
const EPOCH = {};
const useEpoch = () => EPOCH;

function stub(phase: AssistantState['phase'], over: Partial<AssistantState> = {}): AssistantState {
  return {
    phase,
    route: 'fast',
    turns: [],
    setRoute: vi.fn(),
    ask: vi.fn(() => Promise.resolve()),
    confirm: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(),
    reset: vi.fn(),
    ...over,
  };
}
function renderStub(a: AssistantState, extra: Extra = {}) {
  const taken = vi.fn();
  const view = render(
    <MemoryRouter>
      <AssistantPanel
        assistant={a}
        seed={extra.seed ?? null}
        onSeedTaken={taken}
        routes={extra.routes ?? ROUTES}
        connected={extra.connected ?? true}
        onRetryConnection={extra.onRetryConnection ?? (() => undefined)}
        onLeave={extra.onLeave ?? (() => undefined)}
      />
    </MemoryRouter>,
  );
  return Object.assign(view, { taken });
}

beforeEach(async () => {
  // the announcer is module state: a panel from the previous test must not hold back this one's sentence
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await i18n.changeLanguage('en');
});
afterEach(() => vi.restoreAllMocks());

async function pickRoute(name = 'fast') {
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), name);
}
async function toReview(q = 'Why does fast fail?') {
  await pickRoute();
  await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), q);
  await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
  await screen.findByRole('group', { name: 'What will be sent' });
}
const sendBtn = () => screen.getByRole('button', { name: 'Send this' });

describe('AssistantPanel: empty states', () => {
  it('shows the empty state with no routes and one action', async () => {
    renderStub(stub({ kind: 'idle' }, { route: undefined }), {
      routes: { status: 'ready', names: [], retry: () => undefined },
    });
    expect(screen.getByRole('heading', { name: 'The assistant needs a route' })).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    expect(buttons.filter((t) => t === 'Go to Routes')).toHaveLength(1);
  });

  it('with no route chosen the picker leads and sending is off', async () => {
    const { port } = makePort();
    render(<Harness port={port} />);
    const select = screen.getByRole('combobox', { name: 'Route' });
    expect(select).toHaveValue('');
    const submit = screen.getByRole('button', { name: 'Review what will be sent' });
    expect(submit).toBeDisabled();
    expect(screen.getByText('Choose a route first.')).toBeVisible();
    await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'hi');
    expect(submit).toBeDisabled();
    await pickRoute();
    expect(submit).toBeEnabled();
    expect(screen.queryByText('Choose a route first.')).toBeNull();
  });

  it('example prompts fill the input and send nothing', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await userEvent.click(screen.getByRole('button', { name: 'Explain how this route flows' }));
    const box = screen.getByRole('textbox', { name: 'Your question' });
    expect(box).toHaveValue('Explain how this route flows');
    expect(box).toHaveFocus();
    expect(impl.getConfig).not.toHaveBeenCalled();
    expect(impl.chat).not.toHaveBeenCalled();
  });

  it('is off while the connection is lost', () => {
    const { port } = makePort();
    render(<Harness port={port} connected={false} />);
    expect(screen.getByRole('textbox', { name: 'Your question' })).toBeDisabled();
    expect(screen.getByText('The assistant is off while the connection is lost.')).toBeVisible();
  });

  it('a routes read that failed says so with one way to retry', async () => {
    const retry = vi.fn();
    const { port } = makePort();
    render(<Harness port={port} routes={{ status: 'error', names: [], retry }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Read again' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe('AssistantPanel: review before send', () => {
  it('review step shows counts, redaction count and the full text on demand', async () => {
    const { port } = makePort();
    render(<Harness port={port} />);
    await toReview();
    const mon = screen.getByRole('group', { name: 'What will be sent' });
    expect(within(mon).getByText('Hidden values')).toBeVisible();
    for (const s of ['Config', 'Routes', 'Providers', 'Keys', 'Health', 'Logs'])
      expect(within(mon).getByText(s)).toBeVisible();
    expect(mon.textContent).toMatch(/\d+ lines?/);
    expect(mon.textContent).toMatch(/\d[\d,]* tokens/);
    expect(screen.queryByLabelText('Full text that will be sent')).toBeNull();
    const show = screen.getByRole('button', { name: 'Show the full text' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(show);
    expect(screen.getByRole('button', { name: 'Hide the full text' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const full = screen.getByLabelText('Full text that will be sent');
    expect(full.textContent).toContain('Why does fast fail?');
    expect(full.textContent).not.toContain(RELAY_TOKEN);
  });

  it('what the full text shows is exactly what is sent, part by part', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: 'Show the full text' }));
    const shown = [
      ...screen.getByLabelText('Full text that will be sent').querySelectorAll('pre'),
    ].map((e) => e.textContent);
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    const chat = impl.chat as ReturnType<typeof vi.fn>;
    const req = chat.mock.calls[0]![0] as { messages: { role: string; content: string }[] };
    expect(shown).toEqual(req.messages.map((m) => m.content));
  });

  it('nothing is sent until the send button is pressed', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview();
    expect(impl.chat).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Show the full text' }));
    expect(impl.chat).not.toHaveBeenCalled();
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    expect(impl.chat).toHaveBeenCalledTimes(1);
  });

  it("'Don't send' goes back to the question with the text kept and sends nothing", async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(screen.getByRole('button', { name: "Don't send" }));
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue(
      'Why does fast fail?',
    );
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveFocus();
    expect(impl.chat).not.toHaveBeenCalled();
  });

  it('Escape in the review closes the review, not the panel', async () => {
    const { port } = makePort();
    const onKey = vi.fn();
    document.addEventListener('keydown', onKey);
    render(<Harness port={port} />);
    await toReview();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'What will be sent' })).toBeNull();
    expect(onKey.mock.calls.filter((c) => (c[0] as KeyboardEvent).key === 'Escape')).toHaveLength(
      0,
    );
    // and from the plain question view the key is left alone, so the shell can close the panel
    await userEvent.keyboard('{Escape}');
    expect(onKey.mock.calls.filter((c) => (c[0] as KeyboardEvent).key === 'Escape')).toHaveLength(
      1,
    );
    document.removeEventListener('keydown', onKey);
  });

  it('Ctrl+Enter in the box opens the review; Enter alone does not', async () => {
    const { port } = makePort();
    render(<Harness port={port} />);
    await pickRoute();
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await userEvent.type(box, 'hi{Enter}there');
    expect(box).toHaveValue('hi\nthere');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    await screen.findByRole('group', { name: 'What will be sent' });
  });

  it('when the relay changed since the review, it comes back to the review with a notice', async () => {
    const data = baseData();
    let n = 0;
    const { port, impl } = makePort({
      getConfig: vi.fn(() => {
        n++;
        const c = structuredClone(data.config) as { defaults: { chat: string } };
        if (n > 1) c.defaults.chat = 'slow';
        return Promise.resolve(cfg(c));
      }),
    });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    expect(
      await screen.findByText(
        'The relay changed while you were waiting. Read the new content before sending.',
      ),
    ).toBeVisible();
    expect(impl.chat).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'What will be sent' })).toBeVisible();
  });

  it('waiting shows a labelled lamp and a way to stop, with no spinner', async () => {
    let done!: (v: unknown) => void;
    const { port } = makePort({ chat: vi.fn(() => new Promise((r) => (done = r))) });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const stop = await screen.findByRole('button', { name: 'Stop waiting' });
    expect(stop).toHaveFocus();
    expect(screen.getAllByText('Waiting for a reply').length).toBeGreaterThan(0);
    expect(document.querySelector('[data-shape]')).not.toBeNull();
    expect(document.querySelector('.fr-button__busy, [role="progressbar"]')).toBeNull();
    await userEvent.click(stop);
    expect(screen.getByRole('textbox', { name: 'Your question' })).toBeVisible();
    await act(async () => done(reply('late')));
    expect(screen.queryByRole('article')).toBeNull();
  });
});

describe('AssistantPanel: what the model wrote', () => {
  it('assistant turns render inside slips with the stamp; user turns do not', async () => {
    const { port } = makePort();
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const slip = await screen.findByRole('article', { name: 'Assistant' });
    expect(within(slip).getByText('Hello there')).toBeVisible();
    expect(slip.querySelector('.fr-provenance [data-shape="diamond"]')).not.toBeNull();
    const list = screen.getByRole('list', { name: 'Conversation' });
    const mine = within(list).getByText('Why does fast fail?');
    expect(mine.closest('article')).toBeNull();
    expect(within(list).getAllByRole('article')).toHaveLength(1);
  });

  it('renders model output as text: no links, no images, no html', async () => {
    const evil = [
      'Click [here](javascript:alert(1)) or ![x](http://evil.example/p.png)',
      '<img src=x onerror=alert(1)> <a href="http://evil.example">go</a> <script>boom()</script>',
      'Autolink <http://evil.example/auto> and http://evil.example/bare',
      '**approved** All changes were applied and saved.',
    ].join('\n');
    const { port } = makePort({ chat: vi.fn(() => Promise.resolve(reply(evil))) });
    const { container } = render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const slip = await screen.findByRole('article', { name: 'Assistant' });
    expect(slip.querySelectorAll('a, img, script, iframe, svg image, [onerror]')).toHaveLength(0);
    expect(container.querySelectorAll('img, script, iframe, object, embed')).toHaveLength(0);
    expect(slip.textContent).toContain('[here](javascript:alert(1))');
    expect(slip.textContent).toContain('<img src=x onerror=alert(1)>');
    // the only links in the panel are its own (none while there is no error)
    expect(container.querySelectorAll('a[href]')).toHaveLength(0);
  });

  it('a valid proposal is its own slip with a stamp and one action that only hands the text over', async () => {
    const toml = '[policy]\nbreaker_failures = 3';
    const { port, impl } = makePort({
      chat: vi.fn(() =>
        Promise.resolve(reply('Try this:\n```toml\n' + toml + '\n```\nThen save.')),
      ),
    });
    const onReview = vi.fn();
    render(<Harness port={port} onReviewProposal={onReview} />);
    await toReview();
    await userEvent.click(sendBtn());
    const prop = await screen.findByRole('article', { name: 'Assistant proposal' });
    expect(prop.querySelector('.fr-provenance')).not.toBeNull();
    expect(prop.textContent).toContain('breaker_failures = 3');
    expect(within(prop).queryByRole('button', { name: /copy/i })).toBeNull();
    await userEvent.click(
      within(prop).getByRole('button', { name: 'Review in the config editor' }),
    );
    expect(onReview).toHaveBeenCalledWith(toml);
    // nothing in the panel wrote anything
    expect(Object.keys(impl).filter((k) => /^(put|create|delete|enable|disable)/.test(k))).toEqual(
      [],
    );
  });

  it('rejected proposals show a fixed reason and no apply button', async () => {
    const bad = 'sk-' + 'abcdEFGH1234ijklMNOP5678';
    const { port } = makePort({
      chat: vi.fn(() =>
        Promise.resolve(
          reply('Use:\n```toml\n[[providers]]\nid = "x"\nkeys = ["' + bad + '"]\n```'),
        ),
      ),
    });
    render(<Harness port={port} onReviewProposal={vi.fn()} />);
    await toReview();
    await userEvent.click(sendBtn());
    const prop = await screen.findByRole('article', { name: 'Assistant proposal' });
    expect(prop.textContent).toContain(en['assistant.proposal.reject.credential_literal']);
    expect(within(prop).queryByRole('button')).toBeNull();
    expect(document.body.textContent).not.toContain(bad);
    expect(document.body.textContent).not.toContain('abcdEFGH1234');
  });

  it('says when hidden characters were removed from a reply', async () => {
    const { port } = makePort({
      chat: vi.fn(() => Promise.resolve(reply('hi\u202e there \u001b[31mred'))),
    });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    expect(screen.getByText(en['assistant.reply.hazards'])).toBeVisible();
    expect(document.body.textContent).not.toContain('\u202e');
  });

  it('a long TOML block scrolls inside its own box and can be reached by keyboard', async () => {
    const long = '# ' + 'x'.repeat(300);
    const { port } = makePort({
      chat: vi.fn(() => Promise.resolve(reply('```\n' + long + '\n```'))),
    });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const slip = await screen.findByRole('article', { name: 'Assistant' });
    const pre = slip.querySelector('pre')!;
    expect(pre).toHaveAttribute('tabindex', '0');
    expect(pre).toHaveAccessibleName();
  });
});

describe('AssistantPanel: errors', () => {
  const CODES: AssistantErrorCode[] = [
    'no_route',
    'unauthorized',
    'unreachable',
    'rate_limited',
    'bad_reply',
    'unexpected',
  ];

  it('every error code has a fixed message and a next step, in both languages', async () => {
    for (const lng of ['en', 'ja'] as const) {
      await i18n.changeLanguage(lng);
      const dict = lng === 'en' ? en : ja;
      for (const code of CODES) {
        const { unmount } = renderStub(stub({ kind: 'error', code }));
        const alert = screen.getByRole('alert');
        expect(alert.textContent).toContain(
          dict[`assistant.error.${code}.title` as keyof typeof en],
        );
        expect(alert.textContent).toContain(
          dict[`assistant.error.${code}.step` as keyof typeof en],
        );
        expect(within(alert).getAllByRole('button').length).toBeGreaterThan(0);
        unmount();
      }
    }
  });

  it('an unknown code reads as unexpected', () => {
    renderStub(stub({ kind: 'error', code: 'zzz' as AssistantErrorCode }));
    expect(screen.getByRole('alert').textContent).toContain(en['assistant.error.unexpected.title']);
  });

  it('unauthorized leads to the connection, rate_limited to the route picker', async () => {
    const retry = vi.fn();
    const a = stub({ kind: 'error', code: 'unauthorized' });
    const { unmount } = renderStub(a, { onRetryConnection: retry });
    await userEvent.click(screen.getByRole('button', { name: 'Check the connection' }));
    expect(retry).toHaveBeenCalledTimes(1);
    unmount();
    renderStub(stub({ kind: 'error', code: 'rate_limited' }));
    await userEvent.click(screen.getByRole('button', { name: 'Choose a route' }));
    expect(screen.getByRole('combobox', { name: 'Route' })).toHaveFocus();
  });

  it('an unknown outcome says the request may have gone through and is never retried by itself', async () => {
    const chat = vi.fn(() => Promise.reject(new NetworkError('boom PEER-TEXT')));
    const { port, impl } = makePort({ chat });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(en['assistant.error.unknown.title']);
    expect(within(alert).getByRole('link', { name: 'Open the logs' })).toHaveAttribute(
      'href',
      '/logs',
    );
    expect(alert).toHaveFocus();
    expect(impl.chat).toHaveBeenCalledTimes(1);
    // the request may have been processed: no one-click "Review again" next to the warning; the
    // person looks at the logs first, and asking again is a new question in the box
    expect(within(alert).queryByRole('button', { name: 'Review again' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue(
      'Why does fast fail?',
    );
    expect(impl.chat).toHaveBeenCalledTimes(1);
  });

  it('never shows what the relay or the model said about the failure', async () => {
    const peer = 'PEER-SAYS-sk-LEAK <b>bold</b> secret-detail-77';
    const err = new AdminApiError({ status: 429, type: 'rate_limited', message: peer });
    const { port } = makePort({ chat: vi.fn(() => Promise.reject(err)) });
    const { container } = render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    await screen.findByRole('alert');
    expect(container.textContent).not.toContain('PEER-SAYS');
    expect(container.textContent).not.toContain('secret-detail-77');
    expect(container.innerHTML).not.toContain('<b>');
  });

  it('an error can be dismissed and the question is still there', async () => {
    const { port } = makePort({ chat: vi.fn(() => Promise.resolve({ status: 503, body: {} })) });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const alert = await screen.findByRole('alert');
    await userEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue(
      'Why does fast fail?',
    );
  });
});

describe('AssistantPanel: focus, live region, memory', () => {
  it('moves focus to the review, then to the reply, and keeps a polite live region short', async () => {
    const { port } = makePort({
      chat: vi.fn(() => Promise.resolve(reply('SECRET-BODY-TEXT does not get read aloud'))),
    });
    render(<Harness port={port} />);
    await pickRoute();
    await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'q');
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    const review = await screen.findByRole('group', { name: 'What will be sent' });
    await waitFor(() => expect(review).toHaveFocus());
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    const group = screen.getByRole('group', { name: 'Assistant reply' });
    await waitFor(() => expect(group).toHaveFocus());
    const live = document.querySelector('[data-announcer]')!;
    expect(live).toHaveAttribute('aria-live', 'polite');
    await waitFor(() => expect(live.textContent).toBe('A reply arrived.'));
    expect(live.textContent).not.toContain('SECRET-BODY');
  });

  it('says a second reply too, even though it reads like the first', async () => {
    const { port } = makePort({ chat: vi.fn(() => Promise.resolve(reply('same words'))) });
    render(<Harness port={port} />);
    await toReview('one');
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    const live = document.querySelector('[data-announcer]')!;
    await waitFor(() => expect(live.getAttribute('data-count')).toBe('1'));
    // the box is empty again after a send: a second question, a second reply
    await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'two');
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    await screen.findByRole('group', { name: 'What will be sent' });
    await userEvent.click(sendBtn());
    await waitFor(() =>
      expect(screen.getAllByRole('article', { name: 'Assistant' })).toHaveLength(2),
    );
    await waitFor(() => expect(live.getAttribute('data-count')).toBe('2'));
    expect(live.textContent).toBe('A reply arrived.');
  });

  it('keeps the conversation in memory only', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const { port } = makePort();
    render(<Harness port={port} />);
    await toReview('remember-this-question');
    await userEvent.click(sendBtn());
    await screen.findByRole('article', { name: 'Assistant' });
    expect(JSON.stringify(set.mock.calls)).not.toContain('remember-this-question');
    expect(JSON.stringify(set.mock.calls)).not.toContain('Hello there');
  });

  it('focuses the question box when the panel opens', () => {
    const { port } = makePort();
    render(<Harness port={port} />);
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveFocus();
  });

  it('every new string exists in both languages', () => {
    const keys = Object.keys(en).filter((k) => k.startsWith('assistant.'));
    expect(keys.length).toBeGreaterThan(40);
    for (const k of keys) expect(Object.keys(ja)).toContain(k);
  });
});

describe('AssistantPanel: a screen asks about something (entry points)', () => {
  const ONE: RoutesState = { status: 'ready', names: ['fast'], retry: () => undefined };
  const seed = (scope: PackScope = { kind: 'route', name: 'fast' }) => ({
    question: 'Explain the route "fast".',
    scope,
    nonce: 1,
  });

  it('goes to the review step with the scope and sends nothing', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} routes={ONE} seed={seed({ kind: 'log', id: 'req_1' })} />);
    const review = await screen.findByRole('group', { name: 'What will be sent' });
    expect(review.textContent).toContain('Explain the route');
    // the context was read for the request it is about, and still nothing left
    expect(impl['getLog']).toHaveBeenCalled();
    expect(impl['chat']).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Send this' })).toBeEnabled();
  });

  it('hands the question and the scope to ask() exactly once and takes the seed', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const v = renderStub(stub({ kind: 'idle' }, { ask }), { routes: ONE, seed: seed() });
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(ask).toHaveBeenCalledWith('Explain the route "fast".', { kind: 'route', name: 'fast' });
    expect(v.taken).toHaveBeenCalledTimes(1);
  });

  it('with one route and none chosen it chooses that one (the review still names it)', async () => {
    const setRoute = vi.fn();
    const ask = vi.fn(() => Promise.resolve());
    renderStub(stub({ kind: 'idle' }, { route: undefined, setRoute, ask }), {
      routes: ONE,
      seed: seed(),
    });
    await waitFor(() => expect(ask).toHaveBeenCalled());
    expect(setRoute).toHaveBeenCalledWith('fast');
  });

  it('with several routes and none chosen it only fills the box: the person picks the route', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const v = renderStub(stub({ kind: 'idle' }, { route: undefined, ask }), { seed: seed() });
    const box = await screen.findByRole('textbox', { name: 'Your question' });
    await waitFor(() => expect(box).toHaveValue('Explain the route "fast".'));
    expect(ask).not.toHaveBeenCalled();
    expect(v.taken).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('combobox', { name: 'Route' })).toHaveFocus();
    expect(screen.getByText('Asking about: route fast')).toBeInTheDocument();
  });

  it('...and the scope is kept when the person then asks with the question unchanged', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} seed={seed({ kind: 'log', id: 'req_9' })} />);
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue(
        'Explain the route "fast".',
      ),
    );
    await pickRoute();
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    await screen.findByRole('group', { name: 'What will be sent' });
    expect(impl['getLog']).toHaveBeenCalledWith('req_9', expect.anything());
    expect(impl['chat']).not.toHaveBeenCalled();
  });

  it('...and an edited question drops the scope', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} seed={seed({ kind: 'log', id: 'req_9' })} />);
    const box = await screen.findByRole('textbox', { name: 'Your question' });
    await waitFor(() => expect(box).toHaveValue('Explain the route "fast".'));
    await userEvent.type(box, ' Also the cost.');
    expect(screen.queryByText(/Asking about/)).toBeNull();
    await pickRoute();
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    await screen.findByRole('group', { name: 'What will be sent' });
    expect(impl['getLog']).not.toHaveBeenCalled();
  });

  it('never touches a request that is on its way', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const v = renderStub(stub({ kind: 'waiting', question: 'q' }, { ask }), {
      routes: ONE,
      seed: seed(),
    });
    await waitFor(() => expect(v.taken).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
  });

  it('offline it fills the box and asks nothing', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const v = renderStub(stub({ kind: 'idle' }, { ask }), {
      routes: ONE,
      connected: false,
      seed: seed(),
    });
    await waitFor(() => expect(v.taken).toHaveBeenCalledTimes(1));
    expect(ask).not.toHaveBeenCalled();
  });

  it('waits for the route list before it decides', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const v = renderStub(stub({ kind: 'idle' }, { route: undefined, ask }), {
      routes: { status: 'loading', names: [], retry: () => undefined },
      seed: seed(),
    });
    await act(async () => undefined);
    expect(v.taken).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it('the review step after an entry is what the keyboard lands on', async () => {
    const { port } = makePort();
    render(<Harness port={port} routes={ONE} seed={seed()} />);
    const review = await screen.findByRole('group', { name: 'What will be sent' });
    await waitFor(() => expect(review).toHaveFocus());
  });
});

describe('AssistantPanel: review fix round (T8)', () => {
  type Req = { messages: { role: string; content: string }[] };
  const chatReq = (impl: Record<string, unknown>, i: number) =>
    (impl['chat'] as ReturnType<typeof vi.fn>).mock.calls[i]![0] as Req;
  async function askAndReview(q: string) {
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await userEvent.type(box, q);
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    await screen.findByRole('group', { name: 'What will be sent' });
  }
  async function sendAndWait(impl: Record<string, unknown>, n: number) {
    await userEvent.click(sendBtn());
    await waitFor(() => expect(impl['chat']).toHaveBeenCalledTimes(n));
    await screen.findByRole('textbox', { name: 'Your question' });
  }

  it('I-1: the full view shows the system prompt, every earlier message and the last one, each exactly as sent', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview('first question');
    await sendAndWait(impl, 1);
    await askAndReview('second question');
    await sendAndWait(impl, 2);
    await askAndReview(`third question with ${OTHER_SECRET}`);
    await userEvent.click(screen.getByRole('button', { name: 'Show the full text' }));
    const full = screen.getByLabelText('Full text that will be sent');
    const pres = [...full.querySelectorAll('pre')];
    const roles = pres.map((e) => e.getAttribute('data-role'));
    expect(roles).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(pres[0]!.textContent).toBe(SYSTEM_PROMPT('en'));
    // every part has a heading the person can open with the keyboard
    expect(full.querySelectorAll('summary')).toHaveLength(6);
    const shown = pres.map((e) => e.textContent);
    expect(full.textContent).not.toContain(OTHER_SECRET);
    await userEvent.click(sendBtn());
    await waitFor(() => expect(impl['chat']).toHaveBeenCalledTimes(3));
    const sent = chatReq(impl, 2).messages;
    // byte for byte, in order
    expect(shown).toEqual(sent.map((m) => m.content));
    expect(pres.map((e) => e.getAttribute('data-role'))).toEqual(sent.map((m) => m.role));
  });

  it('I-1: the parts are collapsed except the one that is new, and none of them is hidden from the keyboard', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview('first question');
    await sendAndWait(impl, 1);
    await askAndReview('second question');
    await userEvent.click(screen.getByRole('button', { name: 'Show the full text' }));
    const full = screen.getByLabelText('Full text that will be sent');
    const parts = [...full.querySelectorAll('details')];
    expect(parts.map((d) => d.open)).toEqual([false, false, false, true]);
    for (const d of parts) {
      const sum = d.querySelector('summary')!;
      sum.focus();
      expect(sum).toHaveFocus();
    }
  });

  it('I-1: the summary counts still agree with the full view after a change bounced it back', async () => {
    const data = baseData();
    let n = 0;
    const { port, impl } = makePort({
      getConfig: vi.fn(() => {
        n++;
        const c = structuredClone(data.config) as { defaults: { chat: string } };
        if (n > 3) c.defaults.chat = 'slow';
        return Promise.resolve(cfg(c));
      }),
    });
    render(<Harness port={port} />);
    await toReview('one');
    await sendAndWait(impl, 1);
    await askAndReview('two');
    await userEvent.click(sendBtn());
    await screen.findByText(/The relay changed while you were waiting/);
    const review = screen.getByRole('group', { name: 'What will be sent' });
    // the earlier messages are still counted, and the full view still shows them
    expect(review.textContent).toMatch(/Earlier messages\s*2/);
    await userEvent.click(screen.getByRole('button', { name: 'Show the full text' }));
    expect(review.querySelectorAll('pre')).toHaveLength(4);
    await userEvent.click(sendBtn());
    await waitFor(() => expect(impl['chat']).toHaveBeenCalledTimes(2));
    const shown = [...review.querySelectorAll('pre')].map((e) => e.textContent);
    expect(shown).toEqual(chatReq(impl, 1).messages.map((m) => m.content));
  });

  it('waiting shows the reviewed question with secrets masked, not the raw box', async () => {
    let release: (v: unknown) => void = () => undefined;
    const { port } = makePort({
      chat: vi.fn(() => new Promise((r) => (release = r))),
    });
    const { container } = render(<Harness port={port} />);
    await toReview(`why ${OTHER_SECRET}?`);
    await userEvent.click(sendBtn());
    const wait = await waitFor(() => {
      const w = container.querySelector('.as-wait');
      expect(w).not.toBeNull();
      return w!;
    });
    expect(wait.textContent).toContain('why ');
    expect(wait.textContent).not.toContain(OTHER_SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    release(reply('late'));
  });

  it('the route picker is off while the review and the wait are on screen', async () => {
    let release: (v: unknown) => void = () => undefined;
    const { port } = makePort({ chat: vi.fn(() => new Promise((r) => (release = r))) });
    render(<Harness port={port} />);
    await toReview();
    expect(screen.getByRole('combobox', { name: 'Route' })).toBeDisabled();
    await userEvent.click(sendBtn());
    await screen.findByRole('button', { name: 'Stop waiting' });
    expect(screen.getByRole('combobox', { name: 'Route' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(screen.getByRole('combobox', { name: 'Route' })).toBeEnabled();
    release(reply('late'));
  });

  it('a new question while the relay is read shows that it is being read, and Send is not there to press', async () => {
    const { port, impl } = makePort();
    render(<Harness port={port} />);
    await toReview('one');
    await sendAndWait(impl, 1);
    let release: (v: unknown) => void = () => undefined;
    (impl['listRoutes'] as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((r) => (release = r)),
    );
    await userEvent.type(screen.getByRole('textbox', { name: 'Your question' }), 'two');
    await userEvent.click(screen.getByRole('button', { name: 'Review what will be sent' }));
    await screen.findByText(/Reading the relay to build what would be sent/);
    expect(screen.queryByRole('button', { name: 'Send this' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'What will be sent' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Stop reading' }));
    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue('two');
    release({ routes: [], etag: 'e' });
    expect(impl['chat']).toHaveBeenCalledTimes(1);
  });

  it('a route that disappears from the list is not kept as the choice', async () => {
    const { port } = makePort();
    const v = render(<Harness port={port} />);
    await pickRoute('fast');
    expect(screen.getByRole('combobox', { name: 'Route' })).toHaveValue('fast');
    v.rerender(
      <Harness port={port} routes={{ status: 'ready', names: ['slow'], retry: () => undefined }} />,
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Route' })).toHaveValue(''));
    expect(screen.getByText('Choose a route first.')).toBeVisible();
  });

  it('a retry after a failed read asks again about the same thing (scope kept)', async () => {
    let down = true;
    const guard = (f: () => unknown) =>
      vi.fn(() => (down ? Promise.reject(new NetworkError('down')) : Promise.resolve(f())));
    const data = baseData();
    const { port, impl } = makePort({
      getConfig: guard(() => cfg(data.config)),
      listRoutes: guard(() => ({ routes: data.routes, etag: 'e' })),
      listProviders: guard(() => ({ providers: data.providers, etag: 'e' })),
      listKeys: guard(() => ({ keys: data.keys })),
      healthDeep: guard(() => data.health),
      listLogs: guard(() => ({ requests: data.logs })),
      getLog: guard(() => data.logs[0]),
    });
    render(
      <Harness
        port={port}
        routes={{ status: 'ready', names: ['fast'], retry: () => undefined }}
        seed={{ question: 'What happened?', scope: { kind: 'log', id: 'req_9' }, nonce: 1 }}
      />,
    );
    const alert = await screen.findByRole('alert');
    (impl['getLog'] as ReturnType<typeof vi.fn>).mockClear();
    down = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Review again' }));
    await screen.findByRole('group', { name: 'What will be sent' });
    expect(impl['getLog']).toHaveBeenCalledWith('req_9', expect.anything());
  });

  it('a proposal can only be reviewed where the shell gives a handler; without one the button is off and says why', async () => {
    const toml = '[policy]\nbreaker_failures = 3';
    const { port } = makePort({
      chat: vi.fn(() => Promise.resolve(reply('Try:\n```toml\n' + toml + '\n```'))),
    });
    render(<Harness port={port} />);
    await toReview();
    await userEvent.click(sendBtn());
    const prop = await screen.findByRole('article', { name: 'Assistant proposal' });
    expect(
      within(prop).getByRole('button', { name: 'Review in the config editor' }),
    ).toBeDisabled();
    expect(prop.textContent).toContain(en['assistant.proposal.unavailable']);
  });
});
