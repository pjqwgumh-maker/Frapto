// SPDX-License-Identifier: Apache-2.0
import { NetworkError } from '@frapto/api-client';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { TestChatScreen } from './TestChatScreen';
import { apiError, chatOk, log, lost, mkRoute, renderApp } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => vi.restoreAllMocks());

const routes = [mkRoute('fast', ['a/1']), mkRoute('main', ['groq/llama-3.3-70b', 'gemini/flash'])];
const send = () => screen.getByRole('button', { name: 'Send a test chat' });

describe('TestChatScreen', () => {
  it('sends to the selected route and shows content, target and fallback reason', async () => {
    const h = renderApp(<TestChatScreen />, {
      routes,
      defaultChat: 'main',
      chat: chatOk({
        target: 'gemini/flash',
        fallbackReason: 'rate_limited',
        body: { choices: [{ message: { role: 'assistant', content: 'Pong from gemini.' } }] },
      }),
      logById: log('req_1', {
        target: 'gemini/flash',
        attempts: [
          {
            seq: 1,
            target: 'groq/llama-3.3-70b',
            key_name: 'groq-main',
            duration_ms: 38,
            class: 'rate_limited',
          },
          { seq: 2, target: 'gemini/flash', key_name: 'gemini-1', duration_ms: 612 },
        ],
      }),
    });
    const select = await screen.findByLabelText('Route');
    await waitFor(() => expect(select).toHaveValue('main'));
    const box = screen.getByLabelText('Message');
    await userEvent.setup().clear(box);
    await userEvent.setup().type(box, 'ping');
    await userEvent.setup().click(send());
    expect(await screen.findByText('Pong from gemini.')).toBeInTheDocument();
    expect(h.client['chat']).toHaveBeenCalledWith({
      model: 'main',
      messages: [{ role: 'user', content: 'ping' }],
    });
    const outcome = screen.getByRole('region', { name: 'Result' });
    expect(
      within(outcome).getByText('gemini/flash', { selector: '.test-outcome__target' }),
    ).toBeInTheDocument();
    expect(within(outcome).getByText(/because: Rate limited/)).toBeInTheDocument();
  });

  it('shows the attempt trace for a fallback', async () => {
    renderApp(<TestChatScreen />, {
      routes,
      logById: log('req_1', {
        attempts: [
          {
            seq: 1,
            target: 'groq/llama-3.3-70b',
            key_name: 'groq-main',
            duration_ms: 38,
            class: 'rate_limited',
          },
          { seq: 2, target: 'gemini/flash', key_name: 'gemini-1', duration_ms: 612 },
        ],
      }),
      chat: chatOk({ fallbackReason: 'rate_limited' }),
    });
    await screen.findByLabelText('Route');
    await userEvent.setup().click(send());
    const trace = await screen.findByRole('list', { name: 'Attempts, in order' });
    const steps = within(trace).getAllByRole('listitem');
    expect(steps).toHaveLength(2);
    expect(within(steps[0] as HTMLElement).getByText('Rate limited')).toBeInTheDocument();
    expect(within(steps[1] as HTMLElement).getByText('Served')).toBeInTheDocument();
  });

  it('503 shows attempts and a fix hint', async () => {
    renderApp(<TestChatScreen />, {
      routes,
      chat: {
        status: 503,
        requestId: 'req_9',
        body: { error: { type: 'all_targets_failed', message: 'every target failed' } },
      },
      logById: log('req_9', {
        status: 503,
        class: 'all_targets_failed',
        target: '',
        attempts: [
          {
            seq: 1,
            target: 'groq/llama-3.3-70b',
            key_name: 'groq-main',
            duration_ms: 38,
            class: 'auth',
          },
          {
            seq: 2,
            target: 'gemini/flash',
            key_name: 'gemini-1',
            duration_ms: 44,
            class: 'quota_exhausted',
          },
        ],
      }),
    });
    await screen.findByLabelText('Route');
    await userEvent.setup().click(send());
    expect(await screen.findByText('No target answered')).toBeInTheDocument();
    expect(screen.getByText('Key rejected')).toBeInTheDocument();
    expect(screen.getByText('Quota used up')).toBeInTheDocument();
    expect(screen.getByText(/Fix the first failure/)).toBeInTheDocument();
    expect(screen.queryByText('Pong.')).toBeNull();
  });

  it('504 and a lost connection both say the outcome is unknown', async () => {
    const h = renderApp(<TestChatScreen />, {
      routes,
      chat: { status: 504, requestId: '', body: { error: { type: 'timeout', message: 't' } } },
    });
    await screen.findByLabelText('Route');
    const user = userEvent.setup();
    await user.click(send());
    expect(await screen.findByText('The outcome is not known')).toBeInTheDocument();
    h.client['chat']?.mockRejectedValueOnce(new NetworkError('x'));
    await user.click(send());
    await waitFor(() => expect(h.client['chat']).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('The outcome is not known')).toBeInTheDocument();
  });

  it('shows a refusal with its type and message', async () => {
    renderApp(<TestChatScreen />, {
      routes,
      chat: {
        status: 404,
        requestId: 'req_4',
        body: { error: { type: 'model_not_found', message: 'no such route' } },
      },
    });
    await screen.findByLabelText('Route');
    await userEvent.setup().click(send());
    expect(await screen.findByText('The relay refused the request')).toBeInTheDocument();
    expect(screen.getByText('model_not_found')).toBeInTheDocument();
  });

  it('does not put the message in query keys or console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const h = renderApp(<TestChatScreen />, { routes });
    await screen.findByLabelText('Route');
    const user = userEvent.setup();
    const box = screen.getByLabelText('Message');
    await user.clear(box);
    await user.type(box, 'zebra-needle-777');
    await user.click(send());
    await screen.findByText('Pong.');
    const cache = JSON.stringify([
      ...h.qc
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data]),
      ...h.qc
        .getMutationCache()
        .getAll()
        .map((m) => [m.options.mutationKey, m.state.variables]),
    ]);
    expect(cache).not.toContain('zebra-needle-777');
    expect(cache).not.toContain('Pong.');
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain('zebra-needle-777');
    // the input keeps what was typed so the user can send it again
    expect(box).toHaveValue('zebra-needle-777');
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('zebra');
  });

  it('disables send while busy', async () => {
    let release: (r: ReturnType<typeof chatOk>) => void = () => undefined;
    const h = renderApp(<TestChatScreen />, { routes });
    h.client['chat']?.mockImplementation(() => new Promise((r) => (release = r)));
    await screen.findByLabelText('Route');
    await userEvent.setup().click(send());
    const busy = await screen.findByRole('button', { name: 'Send a test chat' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    await userEvent.setup().click(busy);
    expect(h.client['chat']).toHaveBeenCalledTimes(1);
    release(chatOk());
    await screen.findByText('Pong.');
    expect(send()).toBeEnabled();
  });

  it('disables send while the connection is lost', async () => {
    renderApp(<TestChatScreen />, { routes, state: lost });
    await screen.findByLabelText('Route');
    expect(send()).toBeDisabled();
  });

  it('offers route creation when there are no routes', async () => {
    const h = renderApp(<TestChatScreen />, { routes: [] });
    expect(await screen.findByText('No route to send to yet')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Create route' }));
    expect(h.path()).toBe('/routes');
    expect(screen.queryByLabelText('Message')).toBeNull();
  });

  it('says so when the attempt record cannot be read, and keeps the reply', async () => {
    renderApp(<TestChatScreen />, { routes, logById: apiError(404, 'not_found') });
    await screen.findByLabelText('Route');
    await userEvent.setup().click(send());
    expect(await screen.findByText('Pong.')).toBeInTheDocument();
    expect(await screen.findByText(/attempts could not be read/i)).toBeInTheDocument();
  });
});
