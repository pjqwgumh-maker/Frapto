// SPDX-License-Identifier: Apache-2.0
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { NoRoutes } from './NoRoutes';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
});
afterEach(() => vi.restoreAllMocks());

describe('NoRoutes', () => {
  it('no_routes explains where to add a route and opens no link', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onCheck = vi.fn();
    const { container } = renderWith(<NoRoutes onRecheck={onCheck} />, {
      state: { kind: 'online', info: {} as never, stream: { state: 'open' } as never },
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.noRoutes.title']);
    // Where to add one: the two places, as words.
    expect(screen.getByText(en['gate.noRoutes.body'])).toBeInTheDocument();
    expect(en['gate.noRoutes.body']).toMatch(/Relay Desktop/);
    expect(en['gate.noRoutes.body']).toMatch(/frapto-relay/);
    expect(ja['gate.noRoutes.body']).toMatch(/Relay Desktop/);
    expect(ja['gate.noRoutes.body']).toMatch(/frapto-relay/);
    // No link, no URL, nothing that can be opened.
    expect(container.querySelector('a, [href], [target]')).toBeNull();
    expect(container.textContent).not.toMatch(/https?:\/\//);
    await userEvent.setup().click(screen.getByRole('button', { name: en['gate.retry'] }));
    expect(onCheck).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('its only key is the one that looks again', () => {
    renderWith(<NoRoutes onRecheck={() => undefined} />);
    expect(within(screen.getByRole('region')).getAllByRole('button')).toHaveLength(1);
  });
});
