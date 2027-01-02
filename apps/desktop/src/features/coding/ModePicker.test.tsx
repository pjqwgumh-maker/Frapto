// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import type { ModeResult, SelectableMode } from '../../coding/session';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import type { SlipClock } from '../../ui/guard';
import { deferred, setLang, spoken } from '../composer/testkit';
import { ModePicker, type ModeBlock } from './ModePicker';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

/** A clock that moves by hand (the slip's arming wait). */
class Hand implements SlipClock {
  t = 0;
  private timers: { at: number; cb: () => void }[] = [];
  now() {
    return this.t;
  }
  setTimeout(cb: () => void, ms: number) {
    const x = { at: this.t + ms, cb };
    this.timers.push(x);
    return x;
  }
  clearTimeout(h: unknown) {
    this.timers = this.timers.filter((x) => x !== h);
  }
  advance(ms: number) {
    this.t += ms;
    for (const x of this.timers.filter((y) => y.at <= this.t)) {
      this.timers = this.timers.filter((y) => y !== x);
      act(() => x.cb());
    }
  }
}

type Respond = (m: SelectableMode) => ModeResult | Promise<ModeResult>;

/** The parent: holds the mode in memory only, as the screen does, and shows what the server reported. */
function Harness(p: {
  respond: Respond;
  start?: string;
  blocked?: ModeBlock;
  clock?: SlipClock;
  armMs?: number;
}) {
  const [mode, setMode] = useState(p.start ?? 'suggest');
  return (
    <ModePicker
      mode={mode}
      {...(p.blocked ? { blocked: p.blocked } : {})}
      {...(p.clock ? { clock: p.clock } : {})}
      armMs={p.armMs ?? 0}
      onChange={async (m) => {
        const r = await p.respond(m);
        if (r.kind === 'changed') setMode(r.mode);
        return r;
      }}
    />
  );
}

const ok: Respond = (m) => ({ kind: 'changed', mode: m });
const radio = (name: string) => screen.getByRole('radio', { name });
const auto = () => radio(EN['coding.mode.auto_edit']!);
const ask = () => radio(EN['coding.mode.suggest']!);
const settle = async () => act(async () => void (await Promise.resolve()));

function setup(respond: Respond = ok, extra: Partial<Parameters<typeof Harness>[0]> = {}) {
  const fn = vi.fn(respond);
  const view = render(<Harness respond={fn} {...extra} />);
  return { fn, ...view };
}

describe('the two choices', () => {
  it('offers exactly two radios, in a labelled group, and "Ask first" is on by default', () => {
    setup();
    const group = screen.getByRole('radiogroup', { name: EN['coding.mode.legend']! });
    expect(within(group).getAllByRole('radio')).toHaveLength(2);
    expect(ask()).toHaveAttribute('aria-checked', 'true');
    expect(auto()).toHaveAttribute('aria-checked', 'false');
  });
  it('always shows the current mode by name, and what each choice allows', () => {
    setup();
    expect(screen.getByTestId('mode-now')).toHaveTextContent(`Now: ${EN['coding.mode.suggest']}`);
    expect(screen.getByText(EN['coding.mode.suggest_note']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.mode.auto_edit_note']!)).toBeInTheDocument();
    expect(ask()).toHaveAccessibleDescription(EN['coding.mode.suggest_note']!);
  });
  it('there is no third mode and no word for one, in the page or in either language', async () => {
    for (const lang of ['en', 'ja'] as const) {
      await setLang(lang);
      const { unmount } = setup();
      expect(document.body.innerHTML).not.toMatch(/full[-_ ]?auto|trust/i);
      unmount();
    }
    for (const [k, v] of [...Object.entries(EN), ...Object.entries(JA)]) {
      if (k.startsWith('coding.mode.') || k.startsWith('coding.composer.'))
        expect(`${k} ${v}`, k).not.toMatch(/full[-_ ]?auto|trust|全自動|信頼/i);
    }
  });
  it('a mode the screen cannot select is said so and checks no radio', () => {
    setup(ok, { start: 'full-auto' });
    expect(screen.getByTestId('mode-now')).toHaveTextContent(EN['coding.mode.unsupported']!);
    expect(ask()).toHaveAttribute('aria-checked', 'false');
    expect(auto()).toHaveAttribute('aria-checked', 'false');
    expect(document.body.textContent).not.toMatch(/full-auto/);
  });
  it('the words are in Japanese too', async () => {
    await setLang('ja');
    setup();
    expect(screen.getByRole('radio', { name: JA['coding.mode.suggest']! })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'ファイルの編集は確認なし' })).toBeInTheDocument();
  });
  it('a fresh screen is "Ask first" again: nothing is remembered across a remount', async () => {
    const { fn, unmount } = setup();
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(auto()).toHaveAttribute('aria-checked', 'true');
    unmount();
    render(<Harness respond={fn} />);
    expect(ask()).toHaveAttribute('aria-checked', 'true');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });
});

describe('asking less is a decision on a slip', () => {
  it('choosing "Edit files without asking" sends nothing and shows what becomes automatic and what still asks', () => {
    const { fn } = setup();
    fireEvent.click(auto());
    expect(fn).not.toHaveBeenCalled();
    const slip = screen.getByRole('group', { name: new RegExp(EN['coding.mode.slip.tool']!) });
    expect(slip).toHaveTextContent(EN['coding.mode.slip.becomes']!);
    expect(slip).toHaveTextContent(EN['coding.mode.slip.still_asks']!);
    expect(slip).toHaveTextContent(EN['coding.mode.slip.forget']!);
    expect(ask()).toHaveAttribute('aria-checked', 'true'); // still
  });
  it('the slip says commands, the network and anything outside still ask, in both languages', async () => {
    expect(EN['coding.mode.slip.still_asks']).toMatch(/command/);
    expect(EN['coding.mode.slip.still_asks']).toMatch(/network/);
    expect(EN['coding.mode.slip.still_asks']).toMatch(/outside/);
    expect(JA['coding.mode.slip.still_asks']).toMatch(/コマンド/);
    expect(JA['coding.mode.slip.still_asks']).toMatch(/ネットワーク/);
    expect(JA['coding.mode.slip.still_asks']).toMatch(/外/);
    expect(EN['coding.mode.slip.becomes']).toMatch(/inside the work folder/);
  });
  it('the focus starts on Cancel, and Enter on Cancel cancels: nothing goes out', () => {
    const { fn } = setup();
    fireEvent.click(auto());
    const cancel = screen.getByRole('button', { name: EN['coding.mode.slip.cancel']! });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(fn).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: /Edit files/ })).toBeNull();
    expect(auto()).toHaveFocus(); // back where it started
    expect(ask()).toHaveAttribute('aria-checked', 'true');
  });
  it('Enter never confirms (the keydown is stopped on the confirming key)', () => {
    const { fn } = setup();
    fireEvent.click(auto());
    const yes = screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! });
    expect(fireEvent.keyDown(yes, { key: 'Enter', keyCode: 13 })).toBe(false); // prevented
    expect(fn).not.toHaveBeenCalled();
  });
  it('the confirming key waits for the slip to be armed, and a repeat or early press answers nothing', async () => {
    const clock = new Hand();
    const { fn } = setup(ok, { clock, armMs: 700 });
    fireEvent.click(auto());
    const yes = screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! });
    expect(yes).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(yes);
    expect(fn).not.toHaveBeenCalled();
    clock.advance(700);
    expect(yes).not.toHaveAttribute('aria-disabled');
    fireEvent.keyDown(yes, { key: ' ', repeat: true });
    fireEvent.keyUp(yes, { key: ' ' });
    expect(fn).not.toHaveBeenCalled();
    fireEvent.click(yes);
    fireEvent.click(yes);
    await settle();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith('auto-edit');
  });
  it('confirming changes the mode to what the server reported, says so, and announces it', async () => {
    setup();
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(auto()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(`Changed. Now: ${EN['coding.mode.auto_edit']}.`)).toBeInTheDocument();
    expect(await spoken()).toContain(EN['coding.announce.mode_changed']);
    expect(auto()).toHaveFocus();
  });
  it('going back to "Ask first" needs no slip (it asks for more, not less)', async () => {
    const { fn } = setup(ok, { start: 'auto-edit' });
    fireEvent.click(ask());
    expect(screen.queryByRole('group', { name: /Edit files/ })).toBeNull();
    await settle();
    expect(fn).toHaveBeenCalledWith('suggest');
    expect(ask()).toHaveAttribute('aria-checked', 'true');
  });
  it('choosing the mode that is already on does nothing', () => {
    const { fn } = setup();
    fireEvent.click(ask());
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("the answer is the server's, and honest", () => {
  it('a mode different from the one asked for is shown as reported', async () => {
    setup(() => ({ kind: 'changed', mode: 'suggest' }));
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(ask()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/reports a different mode/)).toBeInTheDocument();
  });
  it('a reported mode the screen cannot select is never named', async () => {
    setup(() => ({ kind: 'changed', mode: 'full-auto' }));
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(document.body.textContent).not.toMatch(/full-auto/);
    expect(screen.getByTestId('mode-now')).toHaveTextContent(EN['coding.mode.unsupported']!);
  });
  it('refused: the mode stays what it was and the note says so', async () => {
    setup(() => ({ kind: 'refused' }));
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(ask()).toHaveAttribute('aria-checked', 'true');
    expect(
      screen.getByText(`The change was refused. Still: ${EN['coding.mode.suggest']}.`),
    ).toBeInTheDocument();
    expect(await spoken()).toContain(EN['coding.announce.mode_refused']);
  });
  it('no answer: UNKNOWN, the mode shown is the last confirmed one, and nothing is tried again', async () => {
    const { fn } = setup(() => ({ kind: 'unknown' }));
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(ask()).toHaveAttribute('aria-checked', 'true');
    expect(auto()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/not known whether the change took effect/)).toBeInTheDocument();
    expect(screen.getByTestId('mode-now')).toHaveTextContent(EN['coding.mode.suggest']!);
    expect(await spoken()).toContain(EN['coding.announce.mode_unknown']);
    await settle();
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it('a throw or a rejection is also UNKNOWN', async () => {
    setup(() => Promise.reject(new Error('x')));
    fireEvent.click(auto());
    fireEvent.click(screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }));
    await settle();
    expect(screen.getByText(/not known whether the change took effect/)).toBeInTheDocument();
  });
  it('while the request is out a second press asks nothing', async () => {
    const d = deferred<ModeResult>();
    const { fn } = setup(() => d.promise, { start: 'auto-edit' });
    fireEvent.click(ask());
    fireEvent.click(ask());
    fireEvent.click(auto());
    expect(fn).toHaveBeenCalledTimes(1);
    expect(ask()).toHaveAttribute('aria-disabled', 'true');
    expect(await spoken()).toContain(EN['coding.announce.mode_changing']);
    d.resolve({ kind: 'changed', mode: 'suggest' });
    await settle();
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it('an answer that comes after the screen was left touches nothing', async () => {
    const d = deferred<ModeResult>();
    const { unmount } = setup(() => d.promise, { start: 'auto-edit' });
    fireEvent.click(ask());
    unmount();
    d.resolve({ kind: 'changed', mode: 'suggest' });
    await settle();
    expect(document.body.textContent).toBe('');
  });
});

describe('when it is not offered', () => {
  it('while a turn runs the choices are off, with the reason, and a click asks nothing', () => {
    const { fn } = setup(ok, { blocked: 'running', start: 'auto-edit' });
    expect(ask()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(ask());
    expect(fn).not.toHaveBeenCalled();
    expect(screen.getByText(EN['coding.mode.reason.running']!)).toBeInTheDocument();
    expect(screen.getByRole('radiogroup')).toHaveAccessibleDescription(
      new RegExp(EN['coding.mode.reason.running']!),
    );
  });
  it('while a turn runs a press on "Edit files without asking" opens no slip', () => {
    const { fn } = setup(ok, { blocked: 'running' });
    fireEvent.click(auto());
    expect(screen.queryByRole('button', { name: EN['coding.mode.slip.confirm']! })).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });
  it('after the connection ended the reason says so', () => {
    setup(ok, { blocked: 'closed' });
    expect(screen.getByText(EN['coding.mode.reason.closed']!)).toBeInTheDocument();
  });
  it('a slip that is open when a turn starts goes away and answers nothing', () => {
    const { fn, rerender } = setup();
    fireEvent.click(auto());
    expect(
      screen.getByRole('button', { name: EN['coding.mode.slip.confirm']! }),
    ).toBeInTheDocument();
    rerender(<Harness respond={fn} blocked="running" />);
    expect(screen.queryByRole('button', { name: EN['coding.mode.slip.confirm']! })).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('the keyboard', () => {
  it('Tab reaches the chosen radio only; arrows move the focus and do NOT choose or open the slip', () => {
    const { fn } = setup();
    expect(ask()).toHaveAttribute('tabindex', '0');
    expect(auto()).toHaveAttribute('tabindex', '-1');
    ask().focus();
    fireEvent.keyDown(ask(), { key: 'ArrowDown' });
    expect(auto()).toHaveFocus();
    expect(screen.queryByRole('group', { name: /Edit files/ })).toBeNull();
    expect(fn).not.toHaveBeenCalled();
    fireEvent.keyDown(auto(), { key: 'ArrowRight' });
    expect(ask()).toHaveFocus();
    fireEvent.keyDown(ask(), { key: 'End' });
    expect(auto()).toHaveFocus();
    fireEvent.keyDown(auto(), { key: 'Home' });
    expect(ask()).toHaveFocus();
  });
  it('Enter on "Edit files without asking" opens the slip (it is the press of the choice, not a confirmation)', async () => {
    const user = (await import('@testing-library/user-event')).default.setup();
    const { fn } = setup();
    auto().focus();
    await user.keyboard('{Enter}');
    expect(fn).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: EN['coding.mode.slip.cancel']! })).toHaveFocus();
    await user.keyboard('{Enter}'); // Cancel
    expect(fn).not.toHaveBeenCalled();
    expect(auto()).toHaveFocus();
  });
});
