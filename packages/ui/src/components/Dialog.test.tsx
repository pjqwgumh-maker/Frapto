// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';

function Host({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>open</button>
      <Dialog
        open={open}
        title="Delete key"
        closeLabel="Close"
        onClose={() => {
          onClose?.();
          setOpen(false);
        }}
      >
        <button>first</button>
        <button>last</button>
      </Dialog>
      <button>outside</button>
    </>
  );
}

describe('Dialog', () => {
  it('is labelled by its title', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByText('open'));
    const dlg = screen.getByRole('dialog', { name: 'Delete key' });
    expect(dlg).toHaveAttribute('aria-modal', 'true');
  });

  it('renders nothing while closed', () => {
    render(<Host />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('traps focus and restores it to the trigger on close', async () => {
    const user = userEvent.setup();
    render(<Host />);
    const trigger = screen.getByText('open');
    await user.click(trigger);
    const dlg = screen.getByRole('dialog');
    expect(dlg.contains(document.activeElement)).toBe(true);

    // Tab forward past the last control wraps inside the dialog; Shift+Tab wraps back.
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dlg.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 6; i++) {
      await user.tab({ shift: true });
      expect(dlg.contains(document.activeElement)).toBe(true);
    }

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('wraps Tab from last to first and Shift+Tab from first to last', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByText('open'));
    const close = screen.getByRole('button', { name: 'Close' });
    const last = screen.getByRole('button', { name: 'last' });
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
  });

  it('restores focus to the trigger after Escape', async () => {
    const user = userEvent.setup();
    render(<Host />);
    const trigger = screen.getByText('open');
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Host onClose={onClose} />);
    await user.click(screen.getByText('open'));
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('locks background scroll while open and releases it after', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByText('open'));
    expect(document.body.dataset['frScrollLock']).toBe('true');
    await user.keyboard('{Escape}');
    expect(document.body.dataset['frScrollLock']).toBeUndefined();
  });
});
