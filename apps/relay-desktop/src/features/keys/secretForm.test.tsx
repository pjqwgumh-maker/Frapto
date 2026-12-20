// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '@frapto/api-client';
import { StrictMode } from 'react';
import { useSecretSubmit } from './secretForm';
import { apiError, everywhere, mkKey, problem, renderKeys, SECRET } from './testkit';

let last: Awaited<ReturnType<ReturnType<typeof useSecretSubmit>['submit']>> | undefined;

function Probe({ replace }: { replace?: boolean }) {
  const s = useSecretSubmit();
  return (
    <div>
      <input aria-label="value" ref={s.inputRef} type="password" />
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

  it('has taken the text off the field while createKey is still pending', async () => {
    let release: (k: ReturnType<typeof mkKey>) => void = () => undefined;
    const createKey = vi.fn(() => new Promise<ReturnType<typeof mkKey>>((r) => (release = r)));
    const h = renderKeys(<Probe />, { client: { createKey } });
    await typeAndGo();
    await waitFor(() => expect(createKey).toHaveBeenCalled());
    expect(screen.getByLabelText('value')).toHaveValue('');
    expect(everywhere(h.qc)).not.toContain(SECRET);
    release(mkKey('groq'));
    await waitFor(() => expect(last?.ok).toBe(true));
  });

  it('leaves nothing behind when the component goes away mid-request', async () => {
    let release: (k: ReturnType<typeof mkKey>) => void = () => undefined;
    const createKey = vi.fn(() => new Promise<ReturnType<typeof mkKey>>((r) => (release = r)));
    const h = renderKeys(<Probe />, { client: { createKey } });
    const el = screen.getByLabelText('value') as HTMLInputElement;
    await typeAndGo();
    await waitFor(() => expect(createKey).toHaveBeenCalled());
    h.unmount();
    expect(el.value).toBe('');
    release(mkKey('groq'));
    await waitFor(() => expect(last?.ok).toBe(true));
    expect(el.value).toBe('');
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('works under StrictMode (effects run twice) and still wipes', async () => {
    const h = renderKeys(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(true));
    expect(screen.getByLabelText('value')).toHaveValue('');
    expect(h.client.createKey).toHaveBeenCalledTimes(1);
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it.each([
    ['422', () => problem('value', 'too short')],
    ['network failure', () => new NetworkError('network error')],
    ['unexpected throw', () => new Error(`boom ${SECRET}`)],
  ])('does not log the value on a %s', async (_n, mk) => {
    renderKeys(<Probe />, { client: { createKey: vi.fn(async () => Promise.reject(mk())) } });
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(false));
    for (const s of spyed) expect(JSON.stringify(s.mock.calls)).not.toContain(SECRET);
  });

  it('clears the field even when createKey throws before returning a promise', async () => {
    renderKeys(<Probe />, {
      client: {
        createKey: vi.fn(() => {
          throw new Error(`sync ${SECRET}`);
        }),
      },
    });
    await typeAndGo();
    await waitFor(() => expect(last?.ok).toBe(false));
    expect(screen.getByLabelText('value')).toHaveValue('');
  });
});
