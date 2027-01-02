// SPDX-License-Identifier: Apache-2.0
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import en from '../../i18n/en.json';
import { RelayMissing } from './RelayMissing';
import { renderWith, setLang } from './testkit';

beforeEach(async () => {
  await setLang('en');
});

describe('RelayMissing', () => {
  it('relay_missing shows the start and retry actions and starts nothing by itself', async () => {
    const { api, again } = renderWith(<RelayMissing />);
    expect(screen.getByRole('button', { name: en['gate.start'] })).toBeEnabled();
    expect(screen.getByRole('button', { name: en['gate.retry'] })).toBeEnabled();
    expect(within(screen.getByRole('region')).getAllByRole('button')).toHaveLength(2);
    // Nothing happens on its own: not on mount, not on a re-render, not when the reason changes.
    again({ state: { kind: 'relay_missing', reason: 'timeout' } });
    again({ starting: false });
    await Promise.resolve();
    expect(api.start).not.toHaveBeenCalled();
    expect(api.retry).not.toHaveBeenCalled();
  });

  it('the start button calls start once and the retry button calls retry once', async () => {
    const user = userEvent.setup();
    const { api } = renderWith(<RelayMissing />);
    await user.click(screen.getByRole('button', { name: en['gate.start'] }));
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.retry).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: en['gate.retry'] }));
    expect(api.retry).toHaveBeenCalledTimes(1);
    expect(api.start).toHaveBeenCalledTimes(1);
  });

  it('while starting the start key is busy and swallows clicks, and the retry key waits too', async () => {
    const user = userEvent.setup();
    const { api } = renderWith(<RelayMissing />, { starting: true });
    const start = screen.getByRole('button', { name: en['gate.starting'] });
    expect(start).toHaveAttribute('aria-busy', 'true');
    expect(start).toHaveAttribute('aria-disabled', 'true');
    await user.click(start);
    await user.keyboard('{Enter}');
    expect(api.start).not.toHaveBeenCalled();
    const retry = screen.getByRole('button', { name: en['gate.retry'] });
    expect(retry).toBeDisabled();
    await user.click(retry);
    expect(api.retry).not.toHaveBeenCalled();
  });

  it('says it is starting in words, not only on the key', () => {
    renderWith(<RelayMissing />, { starting: true });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.starting.title']);
  });

  it('without a way to start (a browser), there is no start key, and the command is shown', () => {
    renderWith(<RelayMissing />, { kind: 'none', canStart: false });
    expect(screen.queryByRole('button', { name: en['gate.start'] })).toBeNull();
    expect(screen.getByRole('button', { name: en['gate.retry'] })).toBeInTheDocument();
    expect(screen.getByText('frapto-relay serve')).toBeInTheDocument();
  });

  it.each([
    ['start_failed', 'gate.missing.startFailed'],
    ['timeout', 'gate.missing.timeout'],
  ] as const)(
    'a failed start (%s) gives its own fixed sentence and keeps both keys',
    (reason, key) => {
      renderWith(<RelayMissing />, { state: { kind: 'relay_missing', reason } });
      expect(screen.getByText(en[key])).toBeInTheDocument();
      expect(screen.getByRole('button', { name: en['gate.start'] })).toBeEnabled();
      expect(screen.getByText('frapto-relay serve')).toBeInTheDocument();
    },
  );

  it('a refused origin says which address was refused and how to fix it, and names this window only', () => {
    renderWith(<RelayMissing />, { state: { kind: 'relay_missing', reason: 'origin' } });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(en['gate.origin.title']);
    expect(screen.getByText(en['gate.origin.fix'])).toBeInTheDocument();
    expect(screen.getByText(window.location.origin)).toBeInTheDocument();
  });

  it('a reason outside the closed list reads as the plain sentence and is never shown', () => {
    const HOSTILE = '<img src=x onerror=alert(1)> /home/bob/relay.json';
    const { container } = renderWith(<RelayMissing />, {
      state: { kind: 'relay_missing', reason: HOSTILE as never },
    });
    expect(screen.getByText(en['gate.missing.body'])).toBeInTheDocument();
    expect(container.textContent).not.toContain('bob');
    expect(container.querySelector('img')).toBeNull();
  });

  it('has exactly one h1 and no link', () => {
    const { container } = renderWith(<RelayMissing />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(container.querySelector('a, [href]')).toBeNull();
  });
});
