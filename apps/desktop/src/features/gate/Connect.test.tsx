// SPDX-License-Identifier: Apache-2.0
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/en.json';
import { AuthFailed } from './AuthFailed';
import { Connect } from './Connect';
import { RelayMissing } from './RelayMissing';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
  vi.stubEnv('VITE_WEB_MODE', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const urlField = () => screen.getByLabelText(en['gate.manual.url']);
const tokenField = () => screen.getByLabelText(en['gate.manual.token']) as HTMLInputElement;

describe('Connect (the web-mode form)', () => {
  it('manual connect form is present only in web mode', () => {
    // A manual source in a web-mode build: the form is there, at both gates that can use it.
    const a = renderWith(<RelayMissing />, { kind: 'manual', canStart: false });
    expect(screen.getByRole('button', { name: en['gate.manual.submit'] })).toBeInTheDocument();
    a.unmount();
    const b = renderWith(<AuthFailed />, { kind: 'manual', state: { kind: 'auth_failed' } });
    expect(screen.getByRole('button', { name: en['gate.manual.submit'] })).toBeInTheDocument();
    b.unmount();
    // Inside Tauri (or a plain browser) there is nothing to type.
    for (const kind of ['tauri', 'none'] as const) {
      const r = renderWith(<RelayMissing />, { kind, canStart: kind === 'tauri' });
      expect(screen.queryByLabelText(en['gate.manual.token'])).toBeNull();
      expect(screen.queryByRole('button', { name: en['gate.manual.submit'] })).toBeNull();
      r.unmount();
    }
    // A build made without VITE_WEB_MODE=1 has no form even if a manual source were somehow present.
    vi.stubEnv('VITE_WEB_MODE', '');
    renderWith(<RelayMissing />, { kind: 'manual', canStart: false });
    expect(screen.queryByLabelText(en['gate.manual.token'])).toBeNull();
  });

  it('the manual form clears the token field after connecting', async () => {
    const user = userEvent.setup();
    const { api } = renderWith(<Connect />, { kind: 'manual' });
    await user.clear(urlField());
    await user.type(urlField(), 'http://127.0.0.1:4141');
    await user.type(tokenField(), 'frl_TYPED_TOKEN');
    expect(tokenField().value).toBe('frl_TYPED_TOKEN');
    await user.click(screen.getByRole('button', { name: en['gate.manual.submit'] }));
    expect(api.connectManually).toHaveBeenCalledWith('http://127.0.0.1:4141', 'frl_TYPED_TOKEN');
    expect(tokenField().value).toBe('');
  });

  it('Enter in a field submits, like the key', async () => {
    const user = userEvent.setup();
    const { api } = renderWith(<Connect />, { kind: 'manual' });
    await user.type(tokenField(), 'tok{Enter}');
    expect(api.connectManually).toHaveBeenCalledTimes(1);
  });

  it('typing the token never changes the url or storage, and the field hides it', async () => {
    const user = userEvent.setup();
    const before = window.location.href;
    renderWith(<Connect />, { kind: 'manual' });
    await user.type(tokenField(), 'frl_SECRET_TYPED');
    expect(window.location.href).toBe(before);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    expect(tokenField()).toHaveAttribute('type', 'password');
    expect(tokenField()).toHaveAttribute('autocomplete', 'off');
    // Not in the DOM as text or as an attribute either (the value property is not an attribute).
    expect(document.body.innerHTML).not.toContain('frl_SECRET_TYPED');
  });

  it('a refused entry says why with a fixed sentence, never the text that was typed, and keeps the fields', async () => {
    const user = userEvent.setup();
    const TYPED = 'http://evil.example/SECRETPATH?x=1';
    const { container } = renderWith(<Connect />, {
      kind: 'manual',
      connectManually: vi.fn(() => ({ ok: false as const, reason: 'host' })),
    });
    await user.clear(urlField());
    await user.type(urlField(), TYPED);
    await user.type(tokenField(), 'frl_T');
    await user.click(screen.getByRole('button', { name: en['gate.manual.submit'] }));
    expect(screen.getByText(en['gate.manual.error.host'])).toBeInTheDocument();
    expect(urlField()).toHaveAttribute('aria-invalid', 'true');
    expect(container.textContent).not.toContain('SECRETPATH');
    expect(container.textContent).not.toContain('evil');
    expect(tokenField().value).toBe('frl_T');
    // The person is taken to the field to correct.
    expect(urlField()).toHaveFocus();
  });

  it('an empty token points at the token field', async () => {
    const user = userEvent.setup();
    renderWith(<Connect />, {
      kind: 'manual',
      connectManually: vi.fn(() => ({ ok: false as const, reason: 'token' })),
    });
    await user.click(screen.getByRole('button', { name: en['gate.manual.submit'] }));
    expect(screen.getByText(en['gate.manual.error.token'])).toBeInTheDocument();
    expect(tokenField()).toHaveFocus();
  });

  it('a reason that is not on the closed list reads as "not a web address", not as itself', async () => {
    const user = userEvent.setup();
    const { container } = renderWith(<Connect />, {
      kind: 'manual',
      connectManually: vi.fn(() => ({
        ok: false as const,
        reason: '<b>constructor</b> /home/bob',
      })),
    });
    await user.click(screen.getByRole('button', { name: en['gate.manual.submit'] }));
    expect(screen.getByText(en['gate.manual.error.invalid'])).toBeInTheDocument();
    expect(container.textContent).not.toContain('bob');
  });

  it('offers the address entered last, never a token', () => {
    renderWith(<Connect />, { kind: 'manual', lastUrl: 'http://127.0.0.1:9' });
    expect((urlField() as HTMLInputElement).value).toBe('http://127.0.0.1:9');
    expect(tokenField().value).toBe('');
  });
});
