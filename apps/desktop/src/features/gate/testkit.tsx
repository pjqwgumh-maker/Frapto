// SPDX-License-Identifier: Apache-2.0
import { act, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { i18n } from '../../i18n';

/** A connection the test holds by hand: every action is a spy, nothing runs behind it. */
export function apiOf(over: Partial<ConnectionApi> = {}): ConnectionApi {
  return {
    state: { kind: 'relay_missing' },
    client: null,
    kind: 'tauri',
    canStart: true,
    starting: false,
    retry: vi.fn(),
    start: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    ...over,
  };
}

export function renderWith(ui: ReactElement, over: Partial<ConnectionApi> = {}) {
  const api = apiOf(over);
  const view = render(<ConnectionContext.Provider value={api}>{ui}</ConnectionContext.Provider>);
  const again = (next: Partial<ConnectionApi>) => {
    Object.assign(api, next);
    view.rerender(<ConnectionContext.Provider value={{ ...api }}>{ui}</ConnectionContext.Provider>);
  };
  return { ...view, api, again };
}

export async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}
