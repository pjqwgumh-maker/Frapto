// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HandClock } from '../coding/approval/testkit';
import { Slip } from './Slip';

const labels = { reject: 'Reject', approve: 'Allow' };

function setup(over: Partial<Parameters<typeof Slip>[0]> = {}, armMs = 700) {
  const clock = new HandClock();
  const onApprove = vi.fn();
  const onReject = vi.fn();
  const view = render(
    <Slip
      state="pending"
      risk="medium"
      riskLabel="Risk: medium"
      tool="Rewrite part of a file"
      stateLabel="Waiting for you"
      labels={labels}
      onReject={onReject}
      onApprove={onApprove}
      clock={clock}
      armMs={armMs}
      {...over}
    >
      <p>README.md</p>
    </Slip>,
  );
  const allow = () => screen.getByRole('button', { name: 'Allow' });
  const reject = () => screen.getByRole('button', { name: 'Reject' });
  const arm = () => act(() => clock.advance(armMs));
  return { clock, onApprove, onReject, allow, reject, arm, ...view };
}

describe('Slip: a key held while the slip appears cannot answer it', () => {
  it('Allow is not armed for the first moments: a click does nothing, and it says so (aria-disabled)', () => {
    const s = setup();
    expect(s.allow().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).not.toHaveBeenCalled();
    s.arm();
    expect(s.allow().getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('the wait is measured by the injected clock: one tick short is still not armed', () => {
    const s = setup();
    act(() => s.clock.advance(699));
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).not.toHaveBeenCalled();
    act(() => s.clock.advance(1));
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('Space answers only as a whole press on the button: key down, key up, then the click', () => {
    const s = setup();
    s.arm();
    s.allow().focus();
    fireEvent.keyDown(s.allow(), { key: ' ' });
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('a Space that was pressed before the button had the focus (key up only) gives nothing, even if a click follows', () => {
    const s = setup();
    s.arm();
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).not.toHaveBeenCalled();
  });

  it('a repeating Space (held down) never answers', () => {
    const s = setup();
    s.arm();
    fireEvent.keyDown(s.allow(), { key: ' ' });
    fireEvent.keyDown(s.allow(), { key: ' ', repeat: true });
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).not.toHaveBeenCalled();
  });

  it('after a press that did not count, the next whole Space press does', () => {
    const s = setup();
    s.arm();
    fireEvent.keyDown(s.allow(), { key: ' ' });
    fireEvent.keyDown(s.allow(), { key: ' ', repeat: true });
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).not.toHaveBeenCalled();
    fireEvent.keyDown(s.allow(), { key: ' ' });
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('a click of the pointer counts even right after a key that did not', () => {
    const s = setup();
    s.arm();
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('when the buttons go away and come back, they wait again', () => {
    const s = setup();
    s.arm();
    const again = (actions: 'on' | 'off') => (
      <Slip
        state="pending"
        risk="medium"
        riskLabel="Risk: medium"
        tool="t"
        stateLabel="w"
        labels={labels}
        onReject={s.onReject}
        onApprove={s.onApprove}
        clock={s.clock}
        armMs={700}
        actions={actions}
      >
        <p>x</p>
      </Slip>
    );
    s.rerender(again('off'));
    s.rerender(again('on'));
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).not.toHaveBeenCalled();
    act(() => s.clock.advance(700));
    fireEvent.click(s.allow(), { detail: 1 });
    expect(s.onApprove).toHaveBeenCalledTimes(1);
  });

  it('a Space pressed before the slip was armed never answers', () => {
    const s = setup();
    fireEvent.keyDown(s.allow(), { key: ' ' });
    s.arm();
    fireEvent.keyUp(s.allow(), { key: ' ' });
    fireEvent.click(s.allow(), { detail: 0 });
    expect(s.onApprove).not.toHaveBeenCalled();
  });

  it('Enter never answers on Allow: not armed, armed, repeating, with the keyboard library', async () => {
    const user = userEvent.setup({ delay: null });
    const s = setup();
    s.allow().focus();
    await user.keyboard('{Enter}');
    s.arm();
    await user.keyboard('{Enter}');
    expect(fireEvent.keyDown(s.allow(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(s.allow(), { key: 'Enter' })).toBe(false);
    expect(s.onApprove).not.toHaveBeenCalled();
  });

  it('Enter on Reject is ignored while the slip is young and while it repeats; after that it rejects', async () => {
    const user = userEvent.setup({ delay: null });
    const s = setup();
    expect(s.reject()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(s.onReject).not.toHaveBeenCalled();
    s.arm();
    expect(fireEvent.keyDown(s.reject(), { key: 'Enter', repeat: true })).toBe(false);
    expect(s.onReject).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(s.onReject).toHaveBeenCalledTimes(1);
  });

  it('a press of the pointer on Reject is never held back', () => {
    const s = setup();
    fireEvent.click(s.reject(), { detail: 1 });
    expect(s.onReject).toHaveBeenCalledTimes(1);
  });

  it('a click of a script (no key, no pointer) on Allow before it is armed does nothing', () => {
    const s = setup();
    s.allow().click();
    expect(s.onApprove).not.toHaveBeenCalled();
  });

  it('with no buttons asked for, nothing can be pressed and the focus moves to the slip, not the page', () => {
    const s = setup();
    expect(s.reject()).toHaveFocus();
    s.rerender(
      <Slip
        state="pending"
        risk="medium"
        riskLabel="Risk: medium"
        tool="t"
        stateLabel="Answer sent"
        labels={labels}
        onReject={s.onReject}
        onApprove={s.onApprove}
        clock={s.clock}
        armMs={700}
        actions="off"
      >
        <p>README.md</p>
      </Slip>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('.fd-slip')).toHaveFocus();
  });
});
