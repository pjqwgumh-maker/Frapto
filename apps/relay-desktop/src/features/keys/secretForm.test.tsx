// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '@frapto/api-client';
import { toAssistantSafeKey, useSecretSubmit } from './secretForm';
import { apiError, everywhere, mkKey, problem, renderKeys, SECRET } from './testkit';

let last: Awaited<ReturnType<ReturnType<typeof useSecretSubmit>['submit']>> | undefined;

function Probe({ replace }: { replace?: boolean }) {
  const s = useSecretSubmit();
  return (
    <div>
      <input aria-label="value" ref={s.inputRef} type="password" autoComplete="off" />
      <button
        onClick={async () => {
          last = await s.submit({ name: 'groq', ...(replace ? { replace } : {}) });
        }}
      >
        go
      </button>
      <button onClick={s.clear}>clear</button>
    </div>
  );
}

const spies = ['log', 'info', 'warn', 'error', 'debug'] as const;
let spyed: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  last = undefined;
  spyed = spies.map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => vi.restoreAllMocks());

async function typeAndGo() {
  const u = userEvent.setup();
  await u.type(screen.getByLabelText('value'), SECRET);
  await u.click(screen.getByRole('button', { name: 'go' }));
  return u;
}

describe('useSecretSubmit', () => {
  it('clears the input after success', async () => {
    const h = renderKeys(<Probe />);
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(true));
    expect(screen.getByLabelText('value')).toHaveValue('');
    expect(h.client.createKey).toHaveBeenCalledWith({ name: 'groq', value: SECRET });
  });

  it.each([
    ['422', () => problem('value', 'must not be empty')],
    ['409', () => apiError(409, 'already_exists')],
    ['504', () => apiError(504, 'keychain_timeout')],
    ['network failure', () => new NetworkError('network error')],
  ])('clears the input after a %s', async (_n, mk) => {
    renderKeys(<Probe />, { client: { createKey: vi.fn(async () => Promise.reject(mk())) } });
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(false));
    expect(screen.getByLabelText('value')).toHaveValue('');
    if (last && !last.ok) expect(JSON.stringify(last.error.message)).not.toContain(SECRET);
  });

  it('turns an unexpected throw into a NetworkError without its text', async () => {
    renderKeys(<Probe />, {
      client: { createKey: vi.fn(async () => Promise.reject(new Error(`boom ${SECRET}`))) },
    });
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(false));
    if (last && !last.ok) {
      expect(last.error).toBeInstanceOf(NetworkError);
      expect(last.error.message).not.toContain(SECRET);
    }
  });

  it('sends nothing when the field is empty', async () => {
    const h = renderKeys(<Probe />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'go' }));
    await waitFor(() => expect(last?.ok).toBe(false));
    expect(h.client.createKey).not.toHaveBeenCalled();
  });

  it('never stores the value in the mutation cache or query cache', async () => {
    const h = renderKeys(<Probe />);
    await typeAndGo();
    await waitFor(() => expect(last).toBeDefined());
    expect(h.qc.getMutationCache().getAll()).toHaveLength(0);
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it('does not render the value anywhere in the DOM', async () => {
    const h = renderKeys(<Probe />, {
      client: { createKey: vi.fn(async () => Promise.reject(problem('value', 'too short'))) },
    });
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(false));
    expect(everywhere(h.qc)).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('does not log the value', async () => {
    renderKeys(<Probe />);
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(true));
    for (const s of spyed) expect(JSON.stringify(s.mock.calls)).not.toContain(SECRET);
  });

  it('input is type=password with autocomplete=off', () => {
    renderKeys(<Probe />);
    const el = screen.getByLabelText('value');
    expect(el).toHaveAttribute('type', 'password');
    expect(el).toHaveAttribute('autocomplete', 'off');
  });

  it('clear() empties the field', async () => {
    renderKeys(<Probe />);
    const u = userEvent.setup();
    await u.type(screen.getByLabelText('value'), SECRET);
    await u.click(screen.getByRole('button', { name: 'clear' }));
    expect(screen.getByLabelText('value')).toHaveValue('');
  });

  it('unmount clears the field', async () => {
    const h = renderKeys(<Probe />);
    const el = screen.getByLabelText('value') as HTMLInputElement;
    await userEvent.setup().type(el, SECRET);
    expect(el.value).toBe(SECRET);
    h.unmount();
    expect(el.value).toBe('');
  });
});

describe('toAssistantSafeKey', () => {
  it('drops masked and ref and keeps a lamp state', () => {
    const safe = toAssistantSafeKey(mkKey('groq', { masked: '…abcd' }));
    expect(Object.keys(safe).sort()).toEqual(
      ['disabled', 'id', 'name', 'orphan', 'scheme', 'state'].sort(),
    );
    expect(JSON.stringify(safe)).not.toContain('abcd');
    expect(safe.state).toBe('ok');
    expect(toAssistantSafeKey(mkKey('a', { disabled: true })).state).toBe('disabled');
    expect(toAssistantSafeKey(mkKey('b', { available: false })).state).toBe('invalid');
  });
});
