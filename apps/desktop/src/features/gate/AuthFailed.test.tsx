// SPDX-License-Identifier: Apache-2.0
import { Secret, type EventStream } from '@frapto/api-client';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProvider } from '../../app/connection/ConnectionProvider';
import type { ConnectionSource } from '../../app/connection/source';
import en from '../../i18n/en.json';
import { AuthFailed } from './AuthFailed';
import { Gate } from './Gate';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
});

describe('AuthFailed', () => {
  it('in the app: one sentence, and a single key that reads the connection details again', async () => {
    const user = userEvent.setup();
    const { api } = renderWith(<AuthFailed />, { state: { kind: 'auth_failed' } });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.auth.title']);
    expect(screen.getByText(en['gate.auth.bodyDesktop'])).toBeInTheDocument();
    expect(within(screen.getByRole('region')).getAllByRole('button')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: en['gate.retry'] }));
    expect(api.retry).toHaveBeenCalledTimes(1);
  });

  it('auth_failed never shows the token or the response text', async () => {
    const TOKEN = 'frl_TOKEN_gate_test_90210';
    const PEER = 'Bearer frl_TOKEN_gate_test_90210 rejected by /home/bob/relay.json';
    const source: ConnectionSource = {
      kind: 'tauri',
      read: () =>
        Promise.resolve({
          baseUrl: 'http://127.0.0.1:4141',
          token: new Secret(TOKEN),
          mode: 'attached',
          owned: false,
        }),
    };
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: PEER } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    ) as unknown as typeof fetch;
    const stream = { status: { state: 'connecting' }, close: vi.fn(), retry: vi.fn() };
    const { container } = render(
      <ConnectionProvider
        source={source}
        fetch={fetchImpl}
        openStream={(() => stream as unknown as EventStream) as never}
      >
        <Gate>
          <p>chat</p>
        </Gate>
      </ConnectionProvider>,
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.auth.title']),
    );
    const everything = container.innerHTML + document.body.textContent;
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('frl_');
    expect(everything).not.toContain('bob');
    expect(everything).not.toContain('rejected');
    expect(screen.queryByText('chat')).toBeNull();
  });
});
