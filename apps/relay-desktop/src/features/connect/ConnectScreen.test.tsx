// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { parseLoopbackUrl } from '../../app/connection/manualSource';
import { ConnectScreen } from './ConnectScreen';
import { RelayMissing } from './RelayMissing';
import { ConfigStoreProvider, freshDraft, useConfigDraft } from '../config/configStore';
import { ProviderStoreProvider, useProviderDraft } from '../providers/providerStore';
import { EditorStoreProvider, fresh, useEditorState } from '../routes/editorStore';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

function renderScreen(lastUrl?: string) {
  const api: ConnectionApi = {
    state: { kind: 'auth_failed' },
    client: null,
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
    ...(lastUrl ? { lastUrl } : {}),
  };
  render(
    <ConnectionContext.Provider value={api}>
      <ConnectScreen />
    </ConnectionContext.Provider>,
  );
}

describe('ConnectScreen', () => {
  it('starts from the standard address when none was entered yet', () => {
    renderScreen();
    expect(screen.getByLabelText('Relay address')).toHaveValue('http://127.0.0.1:4141');
  });

  it('after a refused token the address that was entered stays in the field', () => {
    renderScreen('http://127.0.0.1:50123');
    expect(screen.getByLabelText('Relay address')).toHaveValue('http://127.0.0.1:50123');
    expect(screen.getByLabelText('Token')).toHaveValue('');
  });

  it('origin refused: names this page address and the setting to change', () => {
    const api: ConnectionApi = {
      state: { kind: 'relay_missing', reason: 'origin' },
      client: null,
      kind: 'manual',
      retry: vi.fn(),
      connectManually: vi.fn(() => ({ ok: true as const })),
      subscribe: () => () => undefined,
    };
    render(
      <ConnectionContext.Provider value={api}>
        <RelayMissing />
      </ConnectionContext.Provider>,
    );
    expect(screen.getByText('Relay answered but refused this page')).toBeInTheDocument();
    expect(screen.getByText(location.origin)).toBeInTheDocument();
    expect(screen.getByText(/server\.allowed_origins/)).toBeInTheDocument();
    expect(screen.queryByText('Relay was not found')).toBeNull();
  });
});

describe('ConnectScreen: unsaved edits and the relay they came from', () => {
  function Probe() {
    const [prov] = useProviderDraft();
    const [cfg] = useConfigDraft();
    const [route] = useEditorState();
    return <output data-testid="held">{JSON.stringify([prov.dirty, cfg.toml, route.name])}</output>;
  }
  function Seed() {
    const [, setProv] = useProviderDraft();
    const [, setCfg] = useConfigDraft();
    const [, setRoute] = useEditorState();
    return (
      <button
        onClick={() => {
          setProv({ open: { key: 'new' }, fields: null, dirty: true });
          setCfg({ ...freshDraft(), toml: 'typed' });
          setRoute(fresh('smart'));
        }}
      >
        seed
      </button>
    );
  }
  async function setup(lastUrl: string) {
    const api: ConnectionApi = {
      state: { kind: 'auth_failed' },
      client: null,
      kind: 'manual',
      retry: vi.fn(),
      connectManually: vi.fn((u: string) => {
        const r = parseLoopbackUrl(u);
        return r.ok ? { ok: true as const } : r;
      }),
      subscribe: () => () => undefined,
      lastUrl,
    };
    render(
      <ConnectionContext.Provider value={api}>
        <EditorStoreProvider>
          <ConfigStoreProvider>
            <ProviderStoreProvider>
              <Seed />
              <Probe />
              <ConnectScreen />
            </ProviderStoreProvider>
          </ConfigStoreProvider>
        </EditorStoreProvider>
      </ConnectionContext.Provider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'seed' }));
    return user;
  }

  it('a new token for the same relay keeps the drafts', async () => {
    const user = await setup('http://127.0.0.1:4141');
    await user.type(screen.getByLabelText('Token'), 'tok');
    await user.click(screen.getByRole('button', { name: /connect/i }));
    expect(screen.getByTestId('held')).toHaveTextContent('[true,"typed","smart"]');
  });

  it('another relay starts with no drafts', async () => {
    const user = await setup('http://127.0.0.1:4141');
    const url = screen.getByLabelText('Relay address');
    await user.clear(url);
    await user.type(url, 'http://127.0.0.1:5000');
    await user.type(screen.getByLabelText('Token'), 'tok');
    await user.click(screen.getByRole('button', { name: /connect/i }));
    expect(screen.getByTestId('held')).toHaveTextContent('[false,null,""]');
  });

  it('a refused address changes nothing', async () => {
    const user = await setup('http://127.0.0.1:4141');
    const url = screen.getByLabelText('Relay address');
    await user.clear(url);
    await user.type(url, 'https://localhost');
    await user.type(screen.getByLabelText('Token'), 'tok');
    await user.click(screen.getByRole('button', { name: /connect/i }));
    expect(screen.getByTestId('held')).toHaveTextContent('[true,"typed","smart"]');
    expect(screen.getByText(/Start the address with http:\/\//)).toBeInTheDocument();
  });

  it('[::1] is refused with its own message', async () => {
    const user = await setup('http://127.0.0.1:4141');
    const url = screen.getByLabelText('Relay address');
    await user.clear(url);
    await user.click(url);
    await user.paste('http://[::1]:4141');
    await user.type(screen.getByLabelText('Token'), 'tok');
    await user.click(screen.getByRole('button', { name: /connect/i }));
    expect(screen.getByText(/cannot call \[::1\]/)).toBeInTheDocument();
  });
});
