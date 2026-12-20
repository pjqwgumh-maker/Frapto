// SPDX-License-Identifier: Apache-2.0
import { NetworkError } from '@frapto/api-client';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { AddKeyDialog } from './AddKeyDialog';
import { apiError, everywhere, mkKey, okProbe, problem, renderKeys, SECRET } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

function Host(p: { onChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <AddKeyDialog open={open} onClose={() => setOpen(false)} onChanged={p.onChanged ?? vi.fn()} />
    </>
  );
}

async function open() {
  const u = userEvent.setup();
  await u.click(screen.getByRole('button', { name: 'Open' }));
  return u;
}

async function fill(u: ReturnType<typeof userEvent.setup>, name = 'groq-main') {
  await u.type(screen.getByLabelText('Name'), name);
  await u.type(screen.getByLabelText('Key value'), SECRET);
}

const submit = () =>
  screen.getByRole('button', { name: /^(Save|Replace) key and check connection$/ });

describe('AddKeyDialog', () => {
  it('uses a password field that the browser must not remember', async () => {
    renderKeys(<Host />);
    await open();
    const v = screen.getByLabelText('Key value');
    expect(v).toHaveAttribute('type', 'password');
    expect(v).toHaveAttribute('autocomplete', 'new-password');
    expect(v).toHaveAttribute('data-1p-ignore');
    expect(v).toHaveAttribute('data-lpignore', 'true');
    expect(v).toHaveAttribute('data-form-type', 'other');
    expect(screen.getByLabelText('Name')).toHaveAttribute('autocomplete', 'off');
    expect(v).toHaveAttribute('spellcheck', 'false');
    expect(screen.queryByRole('button', { name: /show|reveal/i })).toBeNull();
  });

  it('checks the name on the client but leaves the final word to the server', async () => {
    const h = renderKeys(<Host />);
    const u = await open();
    await u.type(screen.getByLabelText('Name'), '-bad name');
    await u.type(screen.getByLabelText('Key value'), SECRET);
    await u.click(submit());
    expect(await screen.findByText(/Use 1 to 64 letters, digits/)).toBeInTheDocument();
    expect(h.client.createKey).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Key value')).toHaveValue(SECRET); // nothing was sent, nothing to wipe
  });

  it('shows the server problems for the name without echoing the value', async () => {
    const h = renderKeys(<Host />, {
      client: {
        createKey: vi.fn(async () => Promise.reject(problem('name', 'looks like a credential'))),
      },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(await screen.findByText('looks like a credential')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Key value')).toHaveValue('');
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it('asks for the value again when it is empty', async () => {
    const h = renderKeys(<Host />);
    const u = await open();
    await u.type(screen.getByLabelText('Name'), 'groq');
    await u.click(submit());
    expect(await screen.findByText('Enter the key value.')).toBeInTheDocument();
    expect(h.client.createKey).not.toHaveBeenCalled();
  });

  it('offers replace on 409 already_exists and sends replace:true', async () => {
    const createKey = vi
      .fn()
      .mockRejectedValueOnce(apiError(409, 'already_exists'))
      .mockResolvedValueOnce(mkKey('groq-main'));
    const h = renderKeys(<Host />, { client: { createKey } });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(await screen.findByText('A key named groq-main already exists')).toBeInTheDocument();
    expect(screen.getByLabelText('Key value')).toHaveValue(''); // wiped; it must be typed again
    expect(screen.getByLabelText('Key value')).toHaveFocus();
    await u.type(screen.getByLabelText('Key value'), SECRET);
    await u.click(screen.getByRole('button', { name: 'Replace key and check connection' }));
    await waitFor(() => expect(createKey).toHaveBeenCalledTimes(2));
    expect(createKey.mock.calls[0]?.[0]).toEqual({ name: 'groq-main', value: SECRET });
    expect(createKey.mock.calls[1]?.[0]).toEqual({
      name: 'groq-main',
      value: SECRET,
      replace: true,
    });
    await screen.findByText('Saved as groq-main');
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it('saves, then checks the connection and shows the result', async () => {
    const onChanged = vi.fn();
    const h = renderKeys(<Host onChanged={onChanged} />);
    const u = await open();
    await fill(u);
    await u.click(submit());
    await screen.findByText('Saved as groq-main');
    await screen.findByText('Reachable');
    expect(h.client.testKey).toHaveBeenCalledWith(expect.stringMatching(/^key_/));
    expect(onChanged).toHaveBeenCalled();
    expect(everywhere(h.qc)).not.toContain(SECRET);
    expect(document.querySelectorAll('input')).toHaveLength(0); // the form, and its field, are gone
  });

  it('shows a rejected key by shape and word, and keeps the key saved', async () => {
    renderKeys(<Host />, {
      client: {
        testKey: vi.fn(async () => ({
          ...okProbe,
          ok: false,
          class: 'auth',
          keys: [{ ok: false, class: 'auth', status: 401 }],
        })),
      },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(await screen.findByText('Key rejected')).toBeInTheDocument();
    expect(screen.getByText('Saved as groq-main')).toBeInTheDocument();
  });

  it('warns when backend is file', async () => {
    renderKeys(<Host />, {
      client: { createKey: vi.fn(async () => mkKey('groq-main', { backend: 'file' })) },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(
      await screen.findByText(
        'The OS keychain is not available, so the key was saved in a file with permissions 0600.',
      ),
    ).toBeInTheDocument();
  });

  it('after 504 refreshes the list and says it may have completed', async () => {
    const onChanged = vi.fn();
    renderKeys(<Host onChanged={onChanged} />, {
      client: { createKey: vi.fn(async () => Promise.reject(apiError(504, 'keychain_timeout'))) },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(await screen.findByText(/may have been saved anyway/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByLabelText('Key value')).toHaveValue('');
  });

  it('treats a lost connection as outcome unknown: refreshes and never says nothing was saved', async () => {
    const onChanged = vi.fn();
    const h = renderKeys(<Host onChanged={onChanged} />, {
      client: { createKey: vi.fn(async () => Promise.reject(new NetworkError('network error'))) },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    expect(await screen.findByText('Relay did not answer')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/nothing was saved/i);
    expect(document.body.textContent).toMatch(/may have been saved/i);
    expect(screen.getByLabelText('Key value')).toHaveValue('');
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it('binds replace to the name the server refused: editing the name drops it', async () => {
    const createKey = vi
      .fn()
      .mockRejectedValueOnce(apiError(409, 'already_exists'))
      .mockResolvedValueOnce(mkKey('groq-other'));
    renderKeys(<Host />, { client: { createKey } });
    const u = await open();
    await fill(u, 'groq-main');
    await u.click(submit());
    await screen.findByText('A key named groq-main already exists');
    expect(screen.getByRole('button', { name: 'Replace key and check connection' })).toBeVisible();
    await u.type(screen.getByLabelText('Name'), '2');
    expect(screen.queryByText(/already exists/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save key and check connection' })).toBeVisible();
    await u.type(screen.getByLabelText('Key value'), SECRET);
    await u.click(submit());
    await waitFor(() => expect(createKey).toHaveBeenCalledTimes(2));
    expect(createKey.mock.calls[1]?.[0]).toEqual({ name: 'groq-main2', value: SECRET });
    expect('replace' in (createKey.mock.calls[1]?.[0] as object)).toBe(false);
  });

  it('keeps replace when the name is changed back to the refused one', async () => {
    const createKey = vi
      .fn()
      .mockRejectedValueOnce(apiError(409, 'already_exists'))
      .mockResolvedValueOnce(mkKey('ab'));
    renderKeys(<Host />, { client: { createKey } });
    const u = await open();
    await fill(u, 'ab');
    await u.click(submit());
    await screen.findByText('A key named ab already exists');
    await u.type(screen.getByLabelText('Name'), 'c');
    await u.type(screen.getByLabelText('Name'), '{Backspace}');
    expect(await screen.findByText('A key named ab already exists')).toBeInTheDocument();
  });

  it('shows the real 400 invalid_request shape (message only) as type and message', async () => {
    const h = renderKeys(<Host />, {
      client: {
        createKey: vi.fn(async () =>
          Promise.reject(apiError(400, 'invalid_request', 'the request body is not valid JSON')),
        ),
      },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('invalid_request')).toBeInTheDocument();
    expect(within(alert).getByText(/not valid JSON/)).toBeInTheDocument();
    expect(everywhere(h.qc)).not.toContain(SECRET);
  });

  it('moves focus to Done when the form gives way to the saved view', async () => {
    renderKeys(<Host />);
    const u = await open();
    await fill(u);
    await u.click(submit());
    await screen.findByText('Saved as groq-main');
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus();
  });

  it('cannot be closed while the value is in flight, and wipes it on the way', async () => {
    let release: (k: ReturnType<typeof mkKey>) => void = () => undefined;
    const createKey = vi.fn(() => new Promise<ReturnType<typeof mkKey>>((r) => (release = r)));
    const h = renderKeys(<Host />, { client: { createKey } });
    const u = await open();
    await fill(u);
    await u.click(submit());
    await waitFor(() => expect(createKey).toHaveBeenCalled());
    expect(screen.getByLabelText('Key value')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await u.click(screen.getByRole('button', { name: 'Close' }));
    await u.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    release(mkKey('groq-main'));
    await screen.findByText('Saved as groq-main');
    expect(everywhere(h.qc)).not.toContain(SECRET);
    await u.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows type and message of an unexpected API error, not the value', async () => {
    renderKeys(<Host />, {
      client: {
        createKey: vi.fn(async () =>
          Promise.reject(apiError(500, 'internal_error', 'something broke')),
        ),
      },
    });
    const u = await open();
    await fill(u);
    await u.click(submit());
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('internal_error')).toBeInTheDocument();
    expect(within(alert).getByText('something broke')).toBeInTheDocument();
    expect(alert.textContent).not.toContain(SECRET);
  });

  it('wipes the field and the name when closed and reopened', async () => {
    renderKeys(<Host />);
    const u = await open();
    await u.type(screen.getByLabelText('Name'), 'half');
    await u.type(screen.getByLabelText('Key value'), SECRET);
    await u.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
    await u.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByLabelText('Key value')).toHaveValue('');
    expect(screen.getByLabelText('Name')).toHaveValue('');
  });

  it('traps focus and returns it to the trigger', async () => {
    renderKeys(<Host />);
    const u = await open();
    const dialog = screen.getByRole('dialog', { name: 'Add a key' });
    for (let i = 0; i < 8; i++) {
      await u.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus();
  });
});
