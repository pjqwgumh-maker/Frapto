// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { ConnectScreen } from './ConnectScreen';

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
});
