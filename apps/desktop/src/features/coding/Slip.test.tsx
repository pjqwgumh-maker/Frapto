// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import {
  createApprovalController,
  type ApprovalController,
} from '../../coding/approval/controller';
import { HandClock, req } from '../../coding/approval/testkit';
import type { ToolView } from '../../coding/reducer';
import { i18n } from '../../i18n';
import { Ledger } from './Ledger';
import { APPROVAL_ARM_MS, APPROVAL_CONFIRM_MS, useApprovalSlips } from './Slip';
import { tool as mkTool, turn } from './testkit.ledger';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});

/** The screen as the coding screen composes it: the real ledger, the real controller, a clock that moves by hand. */
function Screen(p: {
  ctl: ApprovalController;
  clock: HandClock;
  tools: ToolView[];
  typing?: boolean;
}) {
  const slips = useApprovalSlips(p.ctl, { clock: p.clock });
  return (
    <>
      <textarea aria-label="Message" />
      <Ledger
        turns={[turn({ status: 'running', tools: p.tools })]}
        send={{ phase: 'active', sendId: 'send_1' }}
        requests={new Map()}
        requestFor={slips.requestFor}
        pendingSlip={slips.pendingSlip}
        slipWord={slips.slipWord}
        endingOf={slips.endingOf}
        approvals={p.ctl}
      />
    </>
  );
}

const PENDING = (id: string, call: string, over: Partial<ToolView> = {}): ToolView =>
  mkTool({ toolCallId: call, tool: 'write_file', approval: 'pending', approvalId: id, ...over });

function rig(ids: string[] = ['a:1']) {
  const clock = new HandClock();
  const ctl = createApprovalController({ clock });
  const answers: Record<string, string> = {};
  const ask = (id: string, over: Record<string, unknown> = {}, call = `call_${id}`) => {
    const p = ctl.onApprovalRequest(
      req({ approvalId: id, toolCallId: call, ...over }),
      new AbortController().signal,
    );
    void p.then((d) => (answers[id] = d));
    return p;
  };
  const tools = (over: Partial<ToolView> = {}) => ids.map((id) => PENDING(id, `call_${id}`, over));
  return { clock, ctl, answers, ask, tools };
}

const settle = () => act(async () => void (await Promise.resolve()));
const arm = (c: HandClock) => act(() => c.advance(APPROVAL_ARM_MS));
const btn = (name: RegExp | string) => screen.getByRole('button', { name });

describe('the approval slip', () => {
  it('reads in order: the fixed sentence, the target, the time left, then Reject and Allow; the risk is a word', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    const slip = document.querySelector<HTMLElement>('.fd-slip')!;
    const text = slip.textContent!;
    const pos = (s: string) => text.indexOf(s);
    expect(pos('Risk: ')).toBeGreaterThan(-1);
    expect(pos('src/a.ts')).toBeGreaterThan(-1);
    expect(pos('10:00 left')).toBeGreaterThan(pos('src/a.ts'));
    expect(pos('Reject')).toBeGreaterThan(pos('10:00 left'));
    expect(pos('Allow')).toBeGreaterThan(pos('Reject'));
    const buttons = within(slip)
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(buttons.slice(0, 2)).toEqual(['Reject', 'Allow']);
  });

  it('puts the focus on Reject when it appears, and Enter on Allow or a click too early does nothing', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    expect(btn('Reject')).toHaveFocus();
    fireEvent.click(btn('Allow'), { detail: 1 });
    expect(r.ctl.pending()).toHaveLength(1);
    arm(r.clock);
    const user = userEvent.setup({ delay: null });
    btn('Allow').focus();
    await user.keyboard('{Enter}{Enter}');
    expect(r.ctl.pending()).toHaveLength(1);
    expect(r.answers).toEqual({});
  });

  it('Allow answers approve for that request, from a click after the wait, and from Space', async () => {
    const r = rig(['a:1', 'a:2']);
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    await act(async () => void r.ask('a:2'));
    arm(r.clock);
    const user = userEvent.setup({ delay: null });
    await user.click(btn('Allow'));
    await settle();
    expect(r.answers['a:1']).toBe('approve');
    expect(r.answers['a:2']).toBeUndefined();
    arm(r.clock);
    btn('Allow').focus();
    await user.keyboard(' ');
    await settle();
    expect(r.answers['a:2']).toBe('approve');
  });

  it('after an answer the slip says it was sent, not allowed; when nothing confirms it, the outcome is unknown', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    arm(r.clock);
    await userEvent.setup({ delay: null }).click(btn('Allow'));
    await settle();
    let text = view.container.textContent!;
    expect(text).toContain('Your answer was sent');
    expect(text).not.toMatch(/Allowed|Rejected/);
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    act(() => r.clock.advance(APPROVAL_CONFIRM_MS));
    text = view.container.textContent!;
    expect(text).toContain('Outcome unknown');
    expect(text).not.toMatch(/\bAllowed\b|\bRejected\b/);
    // the server's own word, when it comes, is the one that counts
    view.rerender(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools({ approval: 'approved' })} />);
    expect(view.container.textContent).toContain('Allowed');
  });

  it('a request the turn ended on after the person answered is "outcome unknown", not "withdrawn"', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    arm(r.clock);
    await userEvent.setup({ delay: null }).click(btn('Allow'));
    view.rerender(
      <Screen ctl={r.ctl} clock={r.clock} tools={r.tools({ approval: 'cancelled' })} />,
    );
    expect(view.container.textContent).toContain('Outcome unknown');
  });

  it('counts down from the request by the injected clock; at zero it says time ran out and rejects', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1', { timeoutMs: 125_000 }));
    expect(view.container.textContent).toContain('2:05 left');
    act(() => r.clock.advance(61_000));
    expect(view.container.textContent).toContain('1:04 left');
    act(() => r.clock.advance(64_000));
    await settle();
    expect(r.answers['a:1']).toBe('reject');
    expect(view.container.textContent).toContain('Time ran out: rejected');
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    // after the reducer withdrew it, the word stays
    view.rerender(
      <Screen ctl={r.ctl} clock={r.clock} tools={r.tools({ approval: 'cancelled' })} />,
    );
    expect(view.container.textContent).toContain('Time ran out: rejected');
  });

  it('a cancelled request has no live button and a click on where it was does nothing', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    const allow = btn('Allow');
    act(() => r.ctl.cancel('a:1', 'cancelled'));
    await settle();
    expect(view.container.textContent).toContain('withdrawn');
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    fireEvent.click(allow, { detail: 1 });
    expect(r.answers['a:1']).toBe('reject');
  });

  it('several at once: only the first can be answered; the others say they wait; each answer is for its own id', async () => {
    const r = rig(['a:1', 'a:2', 'a:3']);
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    for (const id of ['a:1', 'a:2', 'a:3']) await act(async () => void r.ask(id));
    expect(screen.getAllByRole('button', { name: 'Allow' })).toHaveLength(1);
    expect(view.container.textContent).toContain('Waiting behind 2 earlier request(s)');
    expect(view.container.textContent).toContain('Waiting behind 1 earlier request(s)');
    arm(r.clock);
    fireEvent.click(btn('Reject'), { detail: 1 });
    await settle();
    expect(r.answers).toEqual({ 'a:1': 'reject' });
    // the second is the first now; it has to be armed again before it can be allowed
    expect(btn('Reject')).toHaveFocus();
    fireEvent.click(btn('Allow'), { detail: 1 });
    fireEvent.click(btn('Allow'), { detail: 2 });
    await settle();
    expect(r.answers).toEqual({ 'a:1': 'reject' });
    arm(r.clock);
    fireEvent.click(btn('Allow'), { detail: 1 });
    await settle();
    expect(r.answers).toEqual({ 'a:1': 'reject', 'a:2': 'approve' });
    expect(r.ctl.pending().map((x) => x.approvalId)).toEqual(['a:3']);
  });

  it('when the screen goes away every waiting request is rejected', async () => {
    const r = rig(['a:1', 'a:2']);
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    await act(async () => void r.ask('a:2'));
    view.unmount();
    await settle();
    expect(r.answers).toEqual({ 'a:1': 'reject', 'a:2': 'reject' });
    expect(r.ctl.pending()).toHaveLength(0);
  });

  it('shows the command in full in a scrollable box, with hidden characters as visible codes', async () => {
    const r = rig();
    const cmd = 'echo ' + 'x'.repeat(5000) + '\u202E end';
    const view = render(
      <Screen
        ctl={r.ctl}
        clock={r.clock}
        tools={r.tools({
          tool: 'run_command',
          summary: {
            summary: 'Run it',
            paths: [],
            command: cmd,
            previewIncomplete: false,
            clipped: false,
          },
        })}
      />,
    );
    await act(
      async () =>
        void r.ask('a:1', {
          tool: 'run_command',
          summary: { summary: 'Run it', paths: [], command: cmd, previewIncomplete: false },
        }),
    );
    const box = view.container.querySelector<HTMLElement>('.fd-work__cmd')!;
    expect(box.textContent!.length).toBeGreaterThan(5000);
    expect(box.textContent).toContain('\\u{202E}');
    expect(box.textContent).not.toContain('\u202E');
    expect(view.container.textContent).not.toContain('display was cut');
  });

  it('does not take the focus from text being typed; it comes when the typing stopped', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    const box = screen.getByLabelText('Message');
    box.focus();
    fireEvent.keyDown(box, { key: 'a' });
    await act(async () => void r.ask('a:1'));
    expect(box).toHaveFocus();
    act(() => r.clock.advance(1000));
    expect(btn('Reject')).toHaveFocus();
  });

  it('takes the focus at once when the person is not typing', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    screen.getByLabelText('Message').focus();
    await act(async () => void r.ask('a:1'));
    expect(btn('Reject')).toHaveFocus();
  });

  it('a Space or Enter held down while the slip appears answers nothing', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    const box = screen.getByLabelText('Message');
    box.focus();
    await act(async () => void r.ask('a:1'));
    act(() => r.clock.advance(1000)); // focus moved to Reject; the key is still down
    arm(r.clock);
    fireEvent.keyDown(btn('Reject'), { key: ' ', repeat: true });
    fireEvent.keyUp(btn('Reject'), { key: ' ' });
    fireEvent.keyDown(btn('Reject'), { key: 'Enter', repeat: true });
    expect(r.answers).toEqual({});
    btn('Allow').focus();
    fireEvent.keyUp(btn('Allow'), { key: ' ' });
    fireEvent.click(btn('Allow'), { detail: 0 });
    fireEvent.keyDown(btn('Allow'), { key: 'Enter', repeat: true });
    expect(r.answers).toEqual({});
  });
});

describe('"every time in this conversation"', () => {
  it('is offered only when the request can be remembered', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1', { canRemember: false }));
    expect(view.container.textContent).not.toContain('Allow every time');
    act(() => r.ctl.cancel('a:1', 'cancelled'));
    await act(async () => void r.ask('a:9', { canRemember: true }, 'call_a:1'));
    for (const bad of [{ hazards: 1 }, { nonAscii: 2 }]) {
      act(() => r.ctl.cancel('a:9', 'cancelled'));
      await act(async () => void r.ask('a:9x', bad, 'call_a:1'));
      expect(view.container.textContent).not.toContain('Allow every time');
      act(() => r.ctl.cancel('a:9x', 'cancelled'));
    }
  });

  it('asks first; nothing is sent until "Allow only this one"; Esc and Cancel answer nothing', async () => {
    const r = rig();
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    const always = btn(/Allow every time in this conversation/);
    const user = userEvent.setup({ delay: null });
    await user.click(always);
    const dlg = screen.getByRole('dialog');
    expect(dlg.textContent).toContain('src/a.ts');
    expect(dlg.textContent).toMatch(/character for character/);
    expect(dlg.textContent).toMatch(/not saved/);
    expect(within(dlg).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(r.answers).toEqual({});
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(always).toHaveFocus();
    expect(r.answers).toEqual({});
    await user.click(always);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(r.answers).toEqual({});
    expect(view.container.textContent).toContain('Allow every time');
  });

  it('"Allow only this one" answers approve_always, not before it is armed and never from Enter', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    const user = userEvent.setup({ delay: null });
    await user.click(btn(/Allow every time in this conversation/));
    const yes = () =>
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Allow only this one' });
    fireEvent.click(yes(), { detail: 1 });
    expect(r.answers).toEqual({});
    arm(r.clock);
    yes().focus();
    await user.keyboard('{Enter}');
    expect(r.answers).toEqual({});
    await user.click(yes());
    await settle();
    expect(r.answers['a:1']).toBe('approve_always');
  });

  it('the dialog goes away with its request', async () => {
    const r = rig();
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    await userEvent.setup({ delay: null }).click(btn(/Allow every time in this conversation/));
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => r.ctl.cancel('a:1', 'cancelled'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('what the person hears', () => {
  const secret = { summary: { summary: 'SECRET-TOOL-TEXT', paths: ['src/a.ts'] } };
  const cases: [string, Partial<ToolView>, string][] = [
    ['server allowed', { approval: 'approved' }, 'Allowed'],
    ['server rejected', { approval: 'rejected' }, 'Rejected'],
  ];
  for (const [name, after, word] of cases)
    it(`${name}: says "${word}" in a fixed sentence, never the text of the tool`, async () => {
      const r = rig();
      const a = createAnnouncer(IMMEDIATE);
      __setAnnouncerForTest(a);
      const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
      await act(async () => void r.ask('a:1', secret));
      view.rerender(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools(after)} />);
      a.flush();
      expect(a.spoken()).toContain(word);
      expect(a.spoken()).not.toContain('SECRET-TOOL-TEXT');
    });

  it('time ran out: says so once, and the sentence stays the same after the reducer withdrew it', async () => {
    const r = rig();
    const a = createAnnouncer(IMMEDIATE);
    __setAnnouncerForTest(a);
    const view = render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1', { ...secret, timeoutMs: 5000 }));
    act(() => r.clock.advance(5000));
    a.flush();
    expect(a.spoken()).toContain('Time ran out, rejected');
    view.rerender(
      <Screen ctl={r.ctl} clock={r.clock} tools={r.tools({ approval: 'cancelled' })} />,
    );
    a.flush();
    expect(a.spoken()).toContain('Time ran out, rejected');
    expect(a.spoken()).not.toContain('SECRET-TOOL-TEXT');
  });

  it('an answer that was never confirmed is announced as unknown, not as allowed', async () => {
    const r = rig();
    const a = createAnnouncer(IMMEDIATE);
    __setAnnouncerForTest(a);
    render(<Screen ctl={r.ctl} clock={r.clock} tools={r.tools()} />);
    await act(async () => void r.ask('a:1'));
    arm(r.clock);
    await userEvent.setup({ delay: null }).click(btn('Allow'));
    a.flush();
    expect(a.spoken()).toContain('Answer sent');
    act(() => r.clock.advance(APPROVAL_CONFIRM_MS));
    a.flush();
    expect(a.spoken()).toContain('Outcome unknown');
    expect(a.spoken()).not.toMatch(/\bAllowed\b/);
  });
});
