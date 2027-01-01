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

  it('marks the app root inert while open and restores it on close', async () => {
    const user = userEvent.setup();
    const { container } = render(<Host />);
    expect(container).not.toHaveAttribute('inert');
    await user.click(screen.getByText('open'));
    expect(container).toHaveAttribute('inert');
    expect(screen.getByRole('dialog').closest('.fr-dialog__scrim')).not.toHaveAttribute('inert');
    await user.keyboard('{Escape}');
    expect(container).not.toHaveAttribute('inert');
  });

  it("leaves the app's one live region alone, so what it says is still heard behind the dialog", async () => {
    const user = userEvent.setup();
    const { container } = render(<Host />);
    const live = document.createElement('div');
    live.setAttribute('data-fr-live', '');
    document.body.appendChild(live);
    const other = document.createElement('div');
    document.body.appendChild(other);
    await user.click(screen.getByText('open'));
    expect(container).toHaveAttribute('inert');
    expect(other).toHaveAttribute('inert');
    expect(live).not.toHaveAttribute('inert');
    await user.keyboard('{Escape}');
    expect(other).not.toHaveAttribute('inert');
    live.remove();
    other.remove();
  });

  it('leaves an element that was already inert inert after close', async () => {
    const user = userEvent.setup();
    const { container } = render(<Host />);
    container.setAttribute('inert', '');
    await user.click(screen.getByText('open'));
    await user.keyboard('{Escape}');
    expect(container).toHaveAttribute('inert');
  });

  it('nested dialogs restore the previous inert state', async () => {
    function Nested() {
      const [a, setA] = useState(true);
      const [b, setB] = useState(true);
      return (
        <>
          <Dialog open={a} title="A" closeLabel="Close A" onClose={() => setA(false)}>
            <p>a</p>
          </Dialog>
          <Dialog open={b} title="B" closeLabel="Close B" onClose={() => setB(false)}>
            <p>b</p>
          </Dialog>
        </>
      );
    }
    const user = userEvent.setup();
    const { container } = render(<Nested />);
    const [scrimA, scrimB] = Array.from(document.querySelectorAll('.fr-dialog__scrim'));
    expect(container).toHaveAttribute('inert');
    expect(scrimA).toHaveAttribute('inert');
    expect(scrimB).not.toHaveAttribute('inert');
    await user.click(screen.getByRole('button', { name: 'Close B' }));
    expect(container).toHaveAttribute('inert');
    expect(scrimA).not.toHaveAttribute('inert');
    await user.click(screen.getByRole('button', { name: 'Close A' }));
    expect(container).not.toHaveAttribute('inert');
  });

  it('with dialogs on top of each other, Escape and Tab belong to the top one only', async () => {
    const closed: string[] = [];
    function Nested() {
      return (
        <>
          <Dialog open title="A" closeLabel="Close A" onClose={() => closed.push('A')}>
            <button>a1</button>
          </Dialog>
          <Dialog open title="B" closeLabel="Close B" onClose={() => closed.push('B')}>
            <button>b1</button>
            <button>b2</button>
          </Dialog>
        </>
      );
    }
    const user = userEvent.setup();
    render(<Nested />);
    await user.keyboard('{Escape}');
    expect(closed).toEqual(['B']);
    // Tab moves inside B (close button -> b1) instead of being pulled into A
    const b1 = screen.getByRole('button', { name: 'b1' });
    const b2 = screen.getByRole('button', { name: 'b2' });
    b2.focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close B' })).toHaveFocus();
    await user.tab();
    expect(b1).toHaveFocus();
  });

  it('focus returns to the opener', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(screen.getByText('open'));
    await user.keyboard('{Escape}');
    expect(screen.getByText('open')).toHaveFocus();
  });
});
