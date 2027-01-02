// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Slip, type SlipState } from './Slip';

const labels = { reject: 'Reject', approve: 'Allow' };

function slip(
  over: Partial<Parameters<typeof Slip>[0]> = {},
  handlers: { onReject?: () => void; onApprove?: () => void } = {},
) {
  return (
    <Slip
      state="pending"
      risk="medium"
      riskLabel="Risk: medium"
      tool="Rewrite part of a file"
      stateLabel="Waiting for you"
      labels={labels}
      onReject={handlers.onReject ?? (() => undefined)}
      onApprove={handlers.onApprove ?? (() => undefined)}
      {...over}
    >
      <p>README.md</p>
    </Slip>
  );
}

describe('Slip', () => {
  it('pending: Reject comes first and takes the focus; Allow comes second', () => {
    render(slip());
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Reject', 'Allow']);
    expect(buttons[0]).toHaveFocus();
    expect(buttons[1]).not.toHaveFocus();
  });

  it('Enter on the focused Reject rejects; Enter never allows', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(slip({}, { onApprove, onReject }));
    await user.keyboard('{Enter}');
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('Enter with the focus on Allow does nothing; a click and Space do allow', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const { rerender } = render(slip({}, { onApprove }));
    const allow = screen.getByRole('button', { name: 'Allow' });
    await user.tab(); // Reject -> Allow
    expect(allow).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(onApprove).not.toHaveBeenCalled();
    await user.keyboard(' ');
    expect(onApprove).toHaveBeenCalledTimes(1);
    rerender(slip({ state: 'pending' }, { onApprove })); // still the same slip
    // A second press of the same slip is ignored: the answer was given once.
    await user.click(allow);
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('a click on Allow allows once', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    render(slip({}, { onApprove }));
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(onApprove).toHaveBeenCalledTimes(1);
  });

  it('there is no shortcut: a key press anywhere in the page does not answer', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(slip({}, { onApprove, onReject }));
    (document.activeElement as HTMLElement).blur(); // the focus is nowhere in particular
    await user.keyboard('ayY');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(onApprove).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
    const allow = screen.getByRole('button', { name: 'Allow' });
    allow.focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('every state other than pending has no buttons, so a late click cannot answer', () => {
    for (const state of ['approved', 'rejected', 'cancelled'] as SlipState[]) {
      const { unmount } = render(slip({ state }));
      expect(screen.queryAllByRole('button'), state).toHaveLength(0);
      unmount();
    }
  });

  it('when the slip stops being pending, the keyboard focus stays in the slip', () => {
    const { rerender, container } = render(slip());
    expect(screen.getByRole('button', { name: 'Reject' })).toHaveFocus();
    rerender(slip({ state: 'cancelled', stateLabel: 'Cancelled' }));
    const root = container.querySelector<HTMLElement>('.fd-slip')!;
    expect(root).toHaveFocus();
    expect(root.getAttribute('tabindex')).toBe('-1');
  });

  it('does not take the focus from where the person moved it', () => {
    const { rerender } = render(
      <>
        <input aria-label="elsewhere" />
        {slip({ autoFocus: false })}
      </>,
    );
    screen.getByLabelText('elsewhere').focus();
    rerender(
      <>
        <input aria-label="elsewhere" />
        {slip({ state: 'rejected', autoFocus: false })}
      </>,
    );
    expect(screen.getByLabelText('elsewhere')).toHaveFocus();
  });

  it('a slip that comes in already decided does not steal the focus', () => {
    render(
      <>
        <input aria-label="elsewhere" />
        {slip({ state: 'approved' })}
      </>,
    );
    screen.getByLabelText('elsewhere').focus();
    expect(screen.getByLabelText('elsewhere')).toHaveFocus();
  });

  it('says the state in a word and the risk in a word and a shape, every time', () => {
    for (const state of ['pending', 'approved', 'rejected', 'cancelled'] as SlipState[]) {
      const { container, unmount } = render(slip({ state, stateLabel: `word ${state}` }));
      expect(screen.getByText(`word ${state}`)).toBeVisible();
      expect(container.querySelector('.fd-slip')!.getAttribute('data-state')).toBe(state);
      expect(screen.getByText('Risk: medium')).toBeInTheDocument();
      expect(container.querySelector('.fd-risk')!.getAttribute('data-shape')).toBe('triangle');
      expect(container.querySelector('.fd-slip__tool')!.textContent).toBe('Rewrite part of a file');
      unmount();
    }
  });

  it('the four states are four different drawings (perforation and glyph), not four colours', () => {
    const drawn = (state: SlipState) => {
      const { container, unmount } = render(slip({ state }));
      const glyph = container.querySelector('.fd-slip__glyph')!.getAttribute('data-glyph');
      const perf = container.querySelector('.fd-slip__perf')!.getAttribute('data-perf');
      unmount();
      return `${glyph}/${perf}`;
    };
    const all = (['pending', 'approved', 'rejected', 'cancelled'] as SlipState[]).map(drawn);
    expect(new Set(all).size).toBe(4);
    expect(drawn('pending')).toContain('dotted');
    expect(drawn('approved')).toContain('closed');
  });

  it('is a group named by what it asks, and the buttons are described by it', () => {
    const { container } = render(slip());
    const group = screen.getByRole('group');
    const name = group.getAttribute('aria-labelledby')!.split(' ');
    expect(name.map((id) => container.querySelector(`#${CSS.escape(id)}`)?.textContent)).toEqual([
      'Waiting for you',
      'Rewrite part of a file',
    ]);
    const reject = screen.getByRole('button', { name: 'Reject' });
    expect(reject.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('has no live region of its own: the one announcer speaks a change that comes from the background', () => {
    const { container } = render(slip());
    expect(container.querySelector('[role], [aria-live]:not([role="group"])')).toBe(
      container.querySelector('[role="group"]'),
    );
    expect(container.innerHTML).not.toMatch(/aria-live|role="(status|alert|log)"/);
  });

  it('shows the note (time left) and any extra action after Allow, only while pending', () => {
    const { rerender } = render(
      slip({ note: '9:42 left', more: <button type="button">Just this session</button> }),
    );
    const names = screen.getAllByRole('button').map((b) => b.textContent);
    expect(names).toEqual(['Reject', 'Allow', 'Just this session']);
    expect(screen.getByText('9:42 left')).toBeInTheDocument();
    rerender(slip({ state: 'approved', note: '9:42 left' }));
    expect(screen.queryByText('9:42 left')).toBeNull();
  });

  it('the slip shows what it was given as text and nothing else', () => {
    const { container } = render(
      slip({ tool: '<img src=x onerror=alert(1)>', stateLabel: '<b>x</b>' }),
    );
    expect(container.querySelector('img, b, [onerror]')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });

  it('an error thrown while answering is not swallowed into an approval', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn(() => {
      throw new Error('boom');
    });
    const onReject = vi.fn();
    const seen: unknown[] = [];
    const handler = (e: ErrorEvent) => {
      seen.push(e.error);
      e.preventDefault();
    };
    window.addEventListener('error', handler);
    render(slip({}, { onApprove, onReject }));
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    // Nothing was answered, so the person can press again (the once-only guard was released).
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    window.removeEventListener('error', handler);
    expect(onApprove).toHaveBeenCalledTimes(2);
    expect(onReject).not.toHaveBeenCalled(); // the caller decides; the slip never turns one answer into another
  });

  it('marks a change of state after it was first drawn (for the one movement), not the first draw', () => {
    const { rerender, container } = render(slip({ state: 'approved' }));
    const root = () => container.querySelector('.fd-slip')!;
    expect(root().getAttribute('data-moved')).toBe('false');
    rerender(slip({ state: 'rejected' }));
    expect(root().getAttribute('data-moved')).toBe('true');
    act(() => undefined);
  });
});
