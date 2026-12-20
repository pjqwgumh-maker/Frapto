// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { PreconditionConflict } from './PreconditionConflict';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

function setup() {
  const h = { keep: vi.fn(), take: vi.fn(), close: vi.fn() };
  render(
    <PreconditionConflict
      open
      mine={{ base_url: 'https://mine.example' }}
      theirs={{ base_url: 'https://theirs.example' }}
      render={(v) => <span>{(v as { base_url: string }).base_url}</span>}
      onKeepMine={h.keep}
      onTakeTheirs={h.take}
      onClose={h.close}
    />,
  );
  return h;
}

describe('PreconditionConflict', () => {
  it('shows mine and theirs side by side', () => {
    setup();
    const dialog = screen.getByRole('dialog');
    const theirs = within(dialog).getByRole('region', { name: 'On the server now' });
    const mine = within(dialog).getByRole('region', { name: 'Your change' });
    expect(within(theirs).getByText('https://theirs.example')).toBeInTheDocument();
    expect(within(mine).getByText('https://mine.example')).toBeInTheDocument();
  });

  it('keeps mine or takes theirs on request', async () => {
    const h = setup();
    const u = userEvent.setup();
    await u.click(screen.getByRole('button', { name: 'Save my change again' }));
    expect(h.keep).toHaveBeenCalledTimes(1);
    await u.click(screen.getByRole('button', { name: 'Use the server version' }));
    expect(h.take).toHaveBeenCalledTimes(1);
  });

  it('closing without choosing keeps both untouched', async () => {
    const h = setup();
    const u = userEvent.setup();
    await u.keyboard('{Escape}');
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.keep).not.toHaveBeenCalled();
    expect(h.take).not.toHaveBeenCalled();
  });

  it('can name its own buttons, disable keep, and show a note', async () => {
    const h = { keep: vi.fn(), take: vi.fn(), close: vi.fn() };
    render(
      <PreconditionConflict
        open
        mine="a"
        theirs="b"
        render={(v) => <span>{String(v)}</span>}
        keepLabel="Delete anyway"
        takeLabel="Keep the provider"
        keepDisabled
        note="hidden values"
        onKeepMine={h.keep}
        onTakeTheirs={h.take}
        onClose={h.close}
      />,
    );
    expect(screen.getByRole('button', { name: 'Delete anyway' })).toBeDisabled();
    expect(screen.getByText('hidden values')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep the provider' }));
    expect(h.take).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape while busy and disables both choices', async () => {
    const h = { keep: vi.fn(), take: vi.fn(), close: vi.fn() };
    render(
      <PreconditionConflict
        open
        busy
        mine="a"
        theirs="b"
        render={(v) => <span>{String(v)}</span>}
        onKeepMine={h.keep}
        onTakeTheirs={h.take}
        onClose={h.close}
      />,
    );
    await userEvent.setup().keyboard('{Escape}');
    expect(h.close).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Use the server version' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});
