// SPDX-License-Identifier: Apache-2.0
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { StoreUnavailable } from './StoreUnavailable';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
});

describe('StoreUnavailable', () => {
  it('store_unavailable keeps the screen usable with a fixed message', async () => {
    const user = userEvent.setup();
    let tries = 0;
    const { container } = renderWith(
      <StoreUnavailable
        onRetry={() => {
          tries += 1;
        }}
      />,
    );
    // A fixed sentence: nothing of the failure (a path, an SQL error) can be in it.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.store.title']);
    expect(screen.getByText(en['gate.store.body'])).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/[\\/]|sqlite|\.db/i);
    // Still usable: the person can try again, and can still switch language and theme.
    await user.click(screen.getByRole('button', { name: en['gate.store.retry'] }));
    expect(tries).toBe(1);
    await user.click(screen.getByRole('button', { name: /English.*日本語/ }));
    expect(i18n.language).toBe('ja');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ja['gate.store.title']);
  });
});
