// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { LIMITS } from '../../store/types';
import { Composer } from './Composer';
import { deferred, setLang, spoken } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

type Props = Parameters<typeof Composer>[0];

function setup(over: Partial<Props> = {}) {
  const onSend = vi.fn<Props['onSend']>();
  const onStop = vi.fn();
  const onRoute = vi.fn();
  const props: Props = {
    busy: false,
    onSend,
    onStop,
    route: 'frapto/auto',
    routes: ['fast', 'smart'],
    onRoute,
    ...over,
  };
  const view = render(<Composer {...props} />);
  const again = (next: Partial<Props>) => view.rerender(<Composer {...props} {...next} />);
  return { ...view, again, onSend, onStop, onRoute };
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const key = (name: RegExp | string) => screen.getByRole('button', { name });
const sendKey = () => key(new RegExp(`^${en['key.send']}`));
const disconnectKey = () => key(new RegExp(`^${en['key.disconnect']}`));
const write = (text: string) => fireEvent.change(field(), { target: { value: text } });
const enter = (over: KeyboardEventInit = {}) =>
  fireEvent.keyDown(field(), { key: 'Enter', keyCode: 13, ...over });

describe('sending', () => {
  it('Enter sends the text and empties the field', () => {
    const { onSend } = setup();
    write('hello');
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('hello');
    expect(field().value).toBe('');
  });

  it('Enter does not also put a line break in the field (the key is consumed)', () => {
    setup();
    write('hello');
    expect(enter()).toBe(false); // fireEvent returns false when preventDefault was called
  });

  it('Ctrl+Enter and Cmd+Enter send too', () => {
    const { onSend } = setup();
    write('a');
    enter({ ctrlKey: true });
    write('b');
    enter({ metaKey: true });
    expect(onSend.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });

  it('Shift+Enter inserts a newline and does not send', async () => {
    const user = userEvent.setup();
    const { onSend } = setup();
    await user.click(field());
    await user.keyboard('one{Shift>}{Enter}{/Shift}two');
    expect(field().value).toBe('one\ntwo');
    expect(onSend).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('one\ntwo');
  });

  it('the send key sends the same text', async () => {
    const user = userEvent.setup();
    const { onSend } = setup();
    write('via key');
    await user.click(sendKey());
    expect(onSend).toHaveBeenCalledWith('via key');
    expect(field().value).toBe('');
  });

  it('sends the text without the blank space at either end, and keeps the inside as typed', () => {
    const { onSend } = setup();
    write('  \n  first\n\n  second  \n\u3000');
    enter();
    expect(onSend).toHaveBeenCalledWith('first\n\n  second');
  });

  it('empty or whitespace-only input cannot be sent: Enter does nothing and the key is not available', () => {
    const { onSend } = setup();
    expect(sendKey()).toBeDisabled();
    enter();
    write('   \n\t\u3000 ');
    expect(sendKey()).toBeDisabled();
    enter();
    enter({ ctrlKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('   \n\t\u3000 '); // nothing was thrown away
  });

  it('the send key becomes available as soon as there is something to send', () => {
    setup();
    write('x');
    expect(sendKey()).toBeEnabled();
  });

  it('places no maxLength on the field: a long paste is never cut off silently', () => {
    setup();
    expect(field()).not.toHaveAttribute('maxlength');
  });
});

describe('IME composition (jsdom cannot drive a real IME: this tests the guard logic only)', () => {
  it('Enter during composition does not send and is left to the IME', () => {
    const { onSend } = setup();
    write('にほん');
    fireEvent.compositionStart(field());
    expect(enter({ isComposing: true })).toBe(true); // not prevented
    expect(enter()).toBe(true); // composing by the flag alone
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('にほん');
  });

  it('Enter after compositionend sends', () => {
    const { onSend } = setup();
    write('日本');
    fireEvent.compositionStart(field());
    fireEvent.compositionEnd(field());
    enter();
    expect(onSend).toHaveBeenCalledWith('日本');
  });

  it('the Enter that Safari sends after compositionend (keyCode 229) does not send', () => {
    const { onSend } = setup();
    write('日本');
    fireEvent.compositionStart(field());
    fireEvent.compositionEnd(field());
    enter({ keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
    enter(); // the next, real Enter
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+Enter during composition does not send either', () => {
    const { onSend } = setup();
    write('x');
    enter({ ctrlKey: true, isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('a composition that is cut off by leaving the field does not leave the guard stuck', () => {
    const { onSend } = setup();
    write('x');
    fireEvent.compositionStart(field());
    fireEvent.blur(field());
    enter();
    expect(onSend).toHaveBeenCalledWith('x');
  });
});

describe('held keys and double activation', () => {
  it('a repeating Enter (held down) does not send, and adds no line break', () => {
    const { onSend } = setup();
    write('x');
    expect(enter({ repeat: true })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('x');
  });

  it('a held Enter after the first send sends nothing more (the field was emptied)', () => {
    const { onSend } = setup();
    write('x');
    enter();
    for (let i = 0; i < 5; i++) enter({ repeat: true });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('two Enter presses in the same moment, before the screen updates, send once', () => {
    const { onSend } = setup();
    act(() => {
      write('x');
      enter();
      enter();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('while a send that was handed over has not finished, a second one is not started', async () => {
    const d = deferred<void>();
    const { onSend } = setup();
    onSend.mockReturnValue(d.promise);
    write('first');
    enter();
    write('second');
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('second'); // kept, not lost
    await act(async () => d.resolve());
    enter();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith('second');
  });

  it('a held Enter on the send key does not click it again', () => {
    const { onSend } = setup();
    write('x');
    const held = fireEvent.keyDown(sendKey(), { key: 'Enter', keyCode: 13, repeat: true });
    expect(held).toBe(false); // prevented: no click follows
    expect(onSend).not.toHaveBeenCalled();
  });

  it('a double click on the send key sends once and does not press the disconnect key that replaces it', () => {
    const { onSend, onStop, again } = setup();
    write('x');
    fireEvent.click(sendKey(), { detail: 1 });
    again({ busy: true });
    fireEvent.click(disconnectKey(), { detail: 2 });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.click(disconnectKey(), { detail: 1 });
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe('the limit', () => {
  const max = LIMITS.inputChars;

  it('input above 32000 characters is refused with the fixed message and is not truncated silently', () => {
    const { onSend } = setup();
    const text = 'a'.repeat(max + 1);
    write(text);
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe(text);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      en['composer.tooLong'].replace('{{max}}', '32,000').replace('{{count}}', '32,001'),
    );
    expect(field()).toHaveAttribute('aria-invalid', 'true');
  });

  it('exactly 32000 characters is accepted', () => {
    const { onSend } = setup();
    write('a'.repeat(max));
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the count is in characters (code points), as the store counts: 32000 emoji pass, 32001 do not', () => {
    const { onSend } = setup();
    write('😀'.repeat(max));
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
    write('😀'.repeat(max + 1));
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('the send key stays pressable when over the limit, so that the refusal can be read', () => {
    const { onSend } = setup();
    write('a'.repeat(max + 1));
    expect(sendKey()).toBeEnabled();
    fireEvent.click(sendKey());
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('the refusal goes away when the text is cut down', () => {
    setup();
    write('a'.repeat(max + 1));
    enter();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    write('a'.repeat(max));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(field()).not.toHaveAttribute('aria-invalid');
  });

  it('a counter with words appears near the limit, and says by how much it is over', () => {
    setup();
    write('a'.repeat(1000));
    expect(screen.queryByText(/\/ 32,000/)).toBeNull();
    write('a'.repeat(29_000));
    expect(screen.getByText('29,000 / 32,000 characters')).toBeInTheDocument();
    write('a'.repeat(max + 12));
    expect(screen.getByText(/12 over/)).toBeInTheDocument();
  });
});

describe('disconnect key', () => {
  it('while busy the same place holds the disconnect key, and the send key is gone', () => {
    const { again } = setup();
    expect(
      screen.queryByRole('button', { name: new RegExp(`^${en['key.disconnect']}`) }),
    ).toBeNull();
    again({ busy: true });
    expect(disconnectKey()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: new RegExp(`^${en['key.send']}`) })).toBeNull();
    expect(disconnectKey().querySelector('[data-glyph="stop"]')).not.toBeNull();
  });

  it('the key is the same element in the same place (focus and layout do not jump)', () => {
    const { again, container } = setup();
    const before = container.querySelector('.fd-key');
    again({ busy: true });
    expect(container.querySelectorAll('.fd-key')).toHaveLength(1);
    expect(container.querySelector('.fd-key')).toBe(before);
  });

  it('pressing it calls onStop, not onSend', () => {
    const { onSend, onStop } = setup({ busy: true });
    fireEvent.click(disconnectKey());
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('Escape does the same, from the field and from the key', () => {
    const { onStop } = setup({ busy: true });
    expect(fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 })).toBe(false); // consumed
    fireEvent.keyDown(disconnectKey(), { key: 'Escape', keyCode: 27 });
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it('Escape when nothing is running does nothing', () => {
    const { onStop } = setup({ busy: false });
    // and left alone, so that whatever else listens for Escape (a dialog) still gets it
    expect(fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 })).toBe(true);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('Escape that cancels an IME conversion does not disconnect', () => {
    const { onStop } = setup({ busy: true });
    fireEvent.compositionStart(field());
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27, isComposing: true });
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 229 });
    expect(onStop).not.toHaveBeenCalled();
  });

  it('Enter while busy sends nothing and keeps the draft', () => {
    const { onSend, onStop } = setup({ busy: true });
    write('next question');
    expect(enter()).toBe(false);
    expect(enter({ ctrlKey: true })).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled(); // Enter never disconnects
    expect(field().value).toBe('next question');
  });

  it('the field stays editable while busy (the next message can be written)', async () => {
    const user = userEvent.setup();
    setup({ busy: true });
    expect(field()).toBeEnabled();
    await user.type(field(), 'abc');
    expect(field().value).toBe('abc');
  });

  it('disconnect tells the user that the relay may still finish the request', () => {
    setup({ busy: true });
    // in words on the screen, and in the name of the key after the visible word
    expect(screen.getByText(en['key.disconnectHint'])).toBeInTheDocument();
    expect(disconnectKey()).toHaveAccessibleName(
      `${en['key.disconnect']}. ${en['key.disconnectHint']}`,
    );
  });

  it('the note is not there when nothing is running', () => {
    setup({ busy: false });
    expect(screen.queryByText(en['key.disconnectHint'])).toBeNull();
    expect(sendKey()).toHaveAccessibleName(en['key.send']);
  });

  it('the disconnect key works even when sending is paused (the connection may be what was lost)', () => {
    const { onStop } = setup({ busy: true, disabled: true });
    expect(disconnectKey()).toBeEnabled();
    fireEvent.click(disconnectKey());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('focus goes back to the field after a key press, so the keyboard is not lost when the key changes', () => {
    const { again } = setup();
    write('x');
    sendKey().focus();
    fireEvent.click(sendKey(), { detail: 1 });
    expect(field()).toHaveFocus();
    again({ busy: true });
    disconnectKey().focus();
    fireEvent.click(disconnectKey(), { detail: 1 });
    expect(field()).toHaveFocus();
  });

  it('is in Japanese when the app is', async () => {
    await setLang('ja');
    setup({ busy: true });
    expect(
      screen.getByRole('button', { name: new RegExp(`^${ja['key.disconnect']}`) }),
    ).toBeInTheDocument();
    expect(screen.getByText(ja['key.disconnectHint'])).toBeInTheDocument();
  });
});

describe('paused', () => {
  it('when disabled nothing is sent, the draft is kept and the reason is in words', () => {
    const { onSend } = setup({ disabled: true });
    write('keep me');
    expect(sendKey()).toBeDisabled();
    enter();
    enter({ ctrlKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('keep me');
    expect(screen.getByText(en['composer.paused'])).toBeInTheDocument();
    expect(field()).toBeEnabled();
  });

  it('is sent again once it is enabled', () => {
    const { onSend, again } = setup({ disabled: true });
    write('x');
    again({ disabled: false });
    enter();
    expect(onSend).toHaveBeenCalledWith('x');
  });
});

describe('the draft', () => {
  it('survives a failed send and is restored (send returns false)', async () => {
    const { onSend } = setup();
    onSend.mockResolvedValue(false);
    write('my long question');
    await act(async () => {
      enter();
    });
    expect(field().value).toBe('my long question');
  });

  it('is restored when the send throws, or when it rejects', async () => {
    const { onSend } = setup();
    onSend.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    write('one');
    await act(async () => {
      enter();
    });
    expect(field().value).toBe('one');
    onSend.mockRejectedValueOnce(new Error('boom'));
    await act(async () => {
      enter();
    });
    expect(field().value).toBe('one');
    expect(onSend).toHaveBeenCalledTimes(2);
  });

  it('is not restored when the send worked (returns nothing, or true)', async () => {
    const { onSend } = setup();
    onSend.mockResolvedValueOnce(undefined).mockResolvedValueOnce(true);
    write('a');
    await act(async () => {
      enter();
    });
    expect(field().value).toBe('');
    write('b');
    await act(async () => {
      enter();
    });
    expect(field().value).toBe('');
  });

  it('a failed send does not wipe what was typed meanwhile: the old text comes back before it', async () => {
    const d = deferred<boolean>();
    const { onSend } = setup();
    onSend.mockReturnValue(d.promise);
    write('first');
    enter();
    write('second');
    await act(async () => d.resolve(false));
    expect(field().value).toBe('first\nsecond');
  });

  it('what was sent is the trimmed text, and a restore brings back what the person typed', async () => {
    const { onSend } = setup();
    onSend.mockResolvedValue(false);
    write('  padded  ');
    await act(async () => {
      enter();
    });
    expect(onSend).toHaveBeenCalledWith('padded');
    expect(field().value).toBe('  padded  ');
  });

  it('is never written to storage, and nothing is announced while typing or sending', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const { onSend } = setup();
    onSend.mockResolvedValue(false);
    write('secret plan');
    await act(async () => {
      enter();
    });
    write('secret plan again');
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(JSON.stringify({ ...localStorage })).not.toContain('secret');
    expect(await spoken()).toBe('');
    set.mockRestore();
  });

  it('the field has no autocomplete or stored suggestions', () => {
    setup();
    expect(field()).toHaveAttribute('autocomplete', 'off');
  });
});

describe('the route picker in the composer', () => {
  it('shows the chosen route and reports a change', () => {
    const { onRoute } = setup({ route: 'route:fast' });
    const select = screen.getByRole<HTMLSelectElement>('combobox');
    expect(select.value).toBe('route:fast');
    fireEvent.change(select, { target: { value: 'route:smart' } });
    expect(onRoute).toHaveBeenCalledWith('route:smart');
  });

  it('is disabled while busy, and free again after', () => {
    const { again } = setup();
    expect(screen.getByRole('combobox')).toBeEnabled();
    again({ busy: true });
    expect(screen.getByRole('combobox')).toBeDisabled();
    again({ busy: false });
    expect(screen.getByRole('combobox')).toBeEnabled();
  });

  it('passes the load state on: a failed read keeps frapto/auto and says so', () => {
    setup({ routes: [], routesStatus: 'failed' });
    expect(
      screen.getByText(en['composer.routesFailed'].replace('{{auto}}', 'frapto/auto')),
    ).toBeInTheDocument();
    expect(within(screen.getByRole('combobox')).getAllByRole('option')).toHaveLength(1);
  });
});

describe('words and structure', () => {
  it('has a named region, a visible label for the field, and the key hint as its description', () => {
    setup();
    expect(screen.getByRole('region', { name: en['composer.region'] })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: en['composer.message'] })).toBeInTheDocument();
    expect(field()).toHaveAccessibleDescription(en['composer.hint']);
  });

  it('the hint in Japanese names the keys', async () => {
    await setLang('ja');
    setup();
    expect(
      screen.getByRole('textbox', { name: ja['composer.message'] }),
    ).toHaveAccessibleDescription(ja['composer.hint']);
    expect(ja['composer.hint']).toContain('Shift+Enter');
  });

  it('while busy the hint no longer says that Enter sends: it says Enter waits and Esc disconnects', () => {
    setup({ busy: true });
    expect(screen.queryByText(en['composer.hint'])).toBeNull();
    expect(screen.getByText(en['composer.hintBusy'])).toBeInTheDocument();
    expect(field()).toHaveAccessibleDescription(en['composer.hintBusy']);
  });

  it('the count is not shown twice: while the refusal is on screen it carries the numbers', () => {
    setup();
    write('a'.repeat(LIMITS.inputChars + 1));
    expect(screen.getByText(/1 over/)).toBeInTheDocument();
    enter();
    expect(screen.queryByText(/1 over/)).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('32,001');
  });

  it('adds no live region of its own beyond the refusal alert', () => {
    const { container } = setup();
    expect(container.querySelector('[aria-live]')).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('what it shows is text: a hostile route name becomes no element', () => {
    const { container } = setup({ routes: ['<img src=x onerror=alert(1)>', 'ok'] });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).not.toContain('onerror');
  });
});
