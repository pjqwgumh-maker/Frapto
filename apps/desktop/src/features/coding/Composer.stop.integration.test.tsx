// SPDX-License-Identifier: Apache-2.0
// The Stop key against the REAL session controller and client over the fake app-server: one interrupt however often it is pressed,
// an approval that waits is turned down (never allowed), and a stop nobody answers is not shown as a stop.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import { liveTurn } from '../../coding/reducer';
import { closeRigs, connectRig, flush, until, type Rig } from '../../coding/testkit/rig';
import { SILENCE, scenarios } from '../../coding/testkit/script';
import en from '../../i18n/en.json';
import { setLang } from '../composer/testkit';
import { Composer } from './Composer';

const EN = en as Record<string, string>;

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});
afterEach(() => closeRigs());

function Screen(p: { rig: Rig }) {
  const state = useSyncExternalStore(p.rig.ctl.subscribe, p.rig.ctl.getState);
  const turn = liveTurn(state);
  const running = state.current?.send.phase === 'active';
  const waiting = (turn?.tools ?? []).filter((x) => x.approval === 'pending').length;
  return (
    <Composer
      running={running}
      stopping={turn?.stopping === true}
      waiting={waiting}
      link={state.current === undefined ? 'no_conversation' : 'ready'}
      mode="suggest"
      draftKey={state.current?.sessionId ?? 'new'}
      onSend={async (text) => (await p.rig.ctl.send(text)).status === 'started'}
      onStop={() => p.rig.ctl.stop()}
    />
  );
}

const calls = (rig: Rig, m: string) => rig.fake.calls.filter((f) => f.method === m).length;

describe('Stop with the real controller', () => {
  it('sends one interrupt for many presses; the waiting approval ends turned down, never allowed', async () => {
    const rig = await connectRig(scenarios.interruptInApproval(), 'hold');
    render(<Screen rig={rig} />);
    await act(async () => void (await rig.ctl.open({ kind: 'new' })));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'edit the file' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', keyCode: 13 });
    await act(async () => {
      await until(() => liveTurn(rig.ctl.getState())?.tools[0]?.approval === 'pending', 'pending');
    });
    expect(screen.getByText(EN['coding.composer.waiting']!)).toBeInTheDocument();
    const key = screen.getByRole('button', { name: /^Stop/ });
    fireEvent.click(key);
    fireEvent.click(key);
    fireEvent.click(key);
    await act(async () => {
      await until(() => liveTurn(rig.ctl.getState())?.status === 'aborted', 'aborted');
    });
    expect(calls(rig, 'session.interrupt')).toBe(1);
    const t = liveTurn(rig.ctl.getState())!;
    expect(t.tools[0]!.approval).toBe('cancelled');
    expect(t.tools[0]!.approval).not.toBe('approved');
    expect(
      rig.fake.approvals.every((a) => a.effective === 'cancelled' || a.effective === 'reject'),
    ).toBe(true);
    expect(rig.fake.approvals.length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /^Send/ })).toBeInTheDocument();
  });

  it('a stop nobody answers is shown as not known, the turn is still running, and a second press asks again', async () => {
    const rig = await connectRig({
      ...scenarios.interruptInStream(),
      'session.interrupt': SILENCE,
    });
    render(<Screen rig={rig} />);
    await act(async () => void (await rig.ctl.open({ kind: 'new' })));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'go' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', keyCode: 13 });
    await act(async () => {
      await until(() => liveTurn(rig.ctl.getState())?.text === 'Once upon', 'text');
    });
    fireEvent.click(screen.getByRole('button', { name: /^Stop/ }));
    await act(async () => {
      await flush();
      rig.clock.advance(30_000);
      await flush();
    });
    expect(screen.getByText(EN['coding.composer.stop_unknown']!)).toBeInTheDocument();
    expect(liveTurn(rig.ctl.getState())?.status).toBe('running');
    fireEvent.click(screen.getByRole('button', { name: /^Stop/ }));
    await act(async () => void (await flush()));
    expect(calls(rig, 'session.interrupt')).toBe(2);
  });

  it('a failed start keeps the words (the text comes back) and nothing was written twice', async () => {
    const rig = await connectRig(scenarios.streaming());
    render(<Screen rig={rig} />);
    // no conversation: sending is off
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', keyCode: 13 });
    expect(calls(rig, 'session.send')).toBe(0);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('hello');
    await act(async () => void (await rig.ctl.open({ kind: 'new' })));
    // the draft typed before the conversation started is the one of 'new'; the conversation has its own empty draft
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });
});
