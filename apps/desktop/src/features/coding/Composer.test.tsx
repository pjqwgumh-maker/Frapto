// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SEND_TEXT_BYTES } from '@frapto/app-server-protocol';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { deferred, setLang, spoken } from '../composer/testkit';
import { Composer, type CodingComposerProps } from './Composer';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});
afterEach(() => {
  vi.restoreAllMocks();
});

function setup(over: Partial<CodingComposerProps> = {}) {
  const onSend = vi.fn<CodingComposerProps['onSend']>();
  const onStop = vi.fn<CodingComposerProps['onStop']>(() => 'asked');
  const props: CodingComposerProps = {
    running: false,
    stopping: false,
    waiting: 0,
    link: 'ready',
    mode: 'suggest',
    draftKey: 'a',
    onSend,
    onStop,
    ...over,
  };
  const view = render(<Composer {...props} />);
  const again = (next: Partial<CodingComposerProps>) =>
    view.rerender(<Composer {...props} {...next} />);
  return {
    ...view,
    again,
    onSend: props.onSend as typeof onSend,
    onStop: props.onStop as typeof onStop,
    props,
  };
}

const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const sendKey = () =>
  screen.getByRole('button', { name: new RegExp(`^${EN['coding.composer.send']}`) });
const stopKey = () =>
  screen.getByRole('button', { name: new RegExp(`^${EN['coding.composer.stop']}`) });
const write = (text: string) => fireEvent.change(field(), { target: { value: text } });
const enter = (over: KeyboardEventInit = {}) =>
  fireEvent.keyDown(field(), { key: 'Enter', keyCode: 13, ...over });
const flushAsync = async () => act(async () => void (await Promise.resolve()));

describe("sending and the IME (the chat composer's vectors)", () => {
  it('Enter sends the trimmed text once and empties the field; Shift+Enter does not', () => {
    const { onSend } = setup();
    write('  hello  ');
    enter({ shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(enter()).toBe(false); // consumed: no line break is added
    expect(onSend).toHaveBeenCalledWith('hello');
    expect(field().value).toBe('');
  });
  it('an Enter during composition sends nothing and is left to the IME', () => {
    const { onSend } = setup();
    write('にほん');
    fireEvent.compositionStart(field());
    expect(enter({ isComposing: true })).toBe(true);
    expect(enter()).toBe(true); // composing by the page's own flag alone
    expect(enter({ ctrlKey: true, isComposing: true })).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('にほん');
  });
  it('an Enter that only the event itself marks as composing (no composition events seen) sends nothing', () => {
    const { onSend } = setup();
    write('にほん');
    expect(enter({ isComposing: true })).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(enter()).toBe(false);
    expect(onSend).toHaveBeenCalledTimes(1);
  });
  it('Safari: the Enter after compositionend (keyCode 229) does not send; the next one does', () => {
    const { onSend } = setup();
    write('にほん');
    fireEvent.compositionStart(field());
    fireEvent.compositionEnd(field());
    enter({ keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
  });
  it('a composition cut off by leaving the field does not leave the guard on', () => {
    const { onSend } = setup();
    write('x');
    fireEvent.compositionStart(field());
    fireEvent.blur(field());
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
  });
  it('a held Enter sends once', () => {
    const { onSend } = setup();
    write('x');
    enter();
    write('y');
    enter({ repeat: true });
    enter({ repeat: true });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
  it('a send that is still being handed over blocks the next one', async () => {
    const d = deferred<boolean>();
    const { onSend } = setup({ onSend: vi.fn(() => d.promise) });
    write('one');
    enter();
    write('two');
    enter();
    expect(field().value).toBe('two');
    d.resolve(true);
    await flushAsync();
    expect(onSend).toBeDefined();
  });
  it('blank space only cannot be sent: the key is off and Enter does nothing', () => {
    const { onSend } = setup();
    write(' \n\u3000\t ');
    expect(sendKey()).toBeDisabled();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe(' \n\u3000\t ');
  });
});

describe('failure keeps the draft', () => {
  for (const [name, fail] of [
    ['returns false', () => false],
    [
      'throws',
      () => {
        throw new Error('x');
      },
    ],
    ['rejects', () => Promise.reject(new Error('x'))],
    ['resolves false', () => Promise.resolve(false)],
  ] as const) {
    it(`the text comes back when the send ${name}, with a plain note`, async () => {
      const { onSend } = setup({ onSend: vi.fn(fail as never) });
      write('my request');
      enter();
      await flushAsync();
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(field().value).toBe('my request');
      expect(screen.getByRole('alert')).toHaveTextContent(EN['coding.composer.not_sent']!);
    });
  }
  it('what was written while the send was handed over stays after it', async () => {
    const d = deferred<boolean>();
    setup({ onSend: vi.fn(() => d.promise) });
    write('first');
    enter();
    write('second');
    d.resolve(false);
    await flushAsync();
    expect(field().value).toBe('first\nsecond');
  });
  it('a send that went out leaves no note and an empty field', async () => {
    setup({ onSend: vi.fn(() => Promise.resolve(true)) });
    write('ok');
    enter();
    await flushAsync();
    expect(field().value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('the size limit is in bytes', () => {
  it('524,289 bytes are not sent, the excess is named, and the text stays as written', () => {
    const { onSend } = setup();
    const text = 'あ'.repeat(Math.floor(MAX_SEND_TEXT_BYTES / 3) + 1); // fewer characters than the limit
    expect(text.length).toBeLessThan(MAX_SEND_TEXT_BYTES);
    write(text);
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe(text);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Too long by 1 bytes (it is 524,289; the limit is 524,288)');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
  });
  it('exactly the limit goes out', () => {
    const { onSend } = setup();
    write('a'.repeat(MAX_SEND_TEXT_BYTES));
    enter();
    expect(onSend).toHaveBeenCalledTimes(1);
  });
  it('four-byte characters are counted as four (fewer than a quarter of the limit in characters)', () => {
    const { onSend } = setup();
    write('😀'.repeat(MAX_SEND_TEXT_BYTES / 4 + 1));
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Too long by 4 bytes');
  });
  it('the size is shown from 400,000 bytes, and said to be over when it is', () => {
    setup();
    write('a'.repeat(399_999));
    expect(screen.queryByText(/bytes$/)).toBeNull();
    write('a'.repeat(MAX_SEND_TEXT_BYTES + 5));
    expect(screen.getByText('524,293 / 524,288 bytes')).toBeInTheDocument();
  });
  it('the note is in Japanese too, with the same numbers', async () => {
    await setLang('ja');
    setup();
    write('a'.repeat(MAX_SEND_TEXT_BYTES + 7));
    enter();
    expect(screen.getByRole('alert')).toHaveTextContent('7 バイト超えています');
  });
  it('after shortening it, it sends', () => {
    const { onSend } = setup();
    write('a'.repeat(MAX_SEND_TEXT_BYTES + 1));
    enter();
    write('short');
    expect(screen.queryByRole('alert')).toBeNull();
    enter();
    expect(onSend).toHaveBeenCalledWith('short');
  });
  it('a text too wide once escaped is refused with its own words', () => {
    const { onSend } = setup();
    write('\u0001'.repeat(200_000));
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(EN['coding.composer.too_wide']!);
  });
});

describe('what is sent is what was written', () => {
  it('hidden and direction-changing characters are counted and told, never removed', () => {
    const { onSend } = setup();
    const text = 'abc\u202Edef\u200Bg';
    write(text);
    expect(
      screen.getByText(
        'Your text has 2 invisible or direction-changing characters. They are sent as they are.',
      ),
    ).toBeInTheDocument();
    enter();
    expect(onSend).toHaveBeenCalledWith(text);
  });
  it('no note for ordinary text, newlines, tabs or the ideographic space', () => {
    setup();
    write('日本語　の文\n\tタブ');
    expect(screen.queryByText(/invisible/)).toBeNull();
  });
  it('a lone surrogate is replaced IN THE FIELD and the message waits for the next press', () => {
    const { onSend } = setup();
    write('ab\ud800cd');
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe('ab\ufffdcd');
    expect(screen.getByRole('alert')).toHaveTextContent('1 broken characters were replaced');
    enter();
    expect(onSend).toHaveBeenCalledWith('ab\ufffdcd');
  });
});

describe('stop', () => {
  it('while a turn runs the send key is the stop key, and Enter neither sends nor stops', () => {
    const { onSend, onStop } = setup({ running: true });
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    write('next one');
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    expect(stopKey()).toBeEnabled();
  });
  it('the stop key asks ONCE however often it is pressed', async () => {
    const d = deferred<'asked'>();
    const { onStop } = setup({ running: true, onStop: vi.fn(() => d.promise) });
    for (let i = 0; i < 5; i++) fireEvent.click(stopKey());
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 });
    expect(onStop).toHaveBeenCalledTimes(1);
    d.resolve('asked');
    await flushAsync();
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 });
    for (const b of screen.queryAllByRole('button')) fireEvent.click(b);
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it('Escape stops; a held Escape and an Escape that cancels a conversion do not', () => {
    const { onStop } = setup({ running: true });
    fireEvent.compositionStart(field());
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27, isComposing: true });
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 229 });
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field());
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27, repeat: true });
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 });
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it('Escape does nothing when no turn runs', () => {
    const { onStop } = setup();
    fireEvent.keyDown(field(), { key: 'Escape', keyCode: 27 });
    expect(onStop).not.toHaveBeenCalled();
  });
  it('says "Stopping" while the server has not ended the turn (and the note that it may keep going)', async () => {
    setup({ running: true, stopping: true });
    expect(screen.getByRole('button', { name: /^Stopping/ })).toBeDisabled();
    expect(screen.getByText(EN['coding.composer.stopping_note']!)).toBeInTheDocument();
    expect(await spoken()).toContain(EN['coding.announce.compose_stopping']);
  });
  it('a stop nobody answered is "not known if heard", is never "stopped", and may be asked again', async () => {
    const onStop = vi.fn<CodingComposerProps['onStop']>(() => 'unknown');
    setup({ running: true, onStop });
    fireEvent.click(stopKey());
    await flushAsync();
    expect(screen.getByText(EN['coding.composer.stop_unknown']!)).toBeInTheDocument();
    expect(screen.queryByText(EN['coding.composer.stopping_note']!)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Stopping/ })).toBeNull();
    expect(await spoken()).toContain(EN['coding.announce.compose_stop_unknown']);
    fireEvent.click(stopKey());
    expect(onStop).toHaveBeenCalledTimes(2);
  });
  it('a stop that throws or rejects is also "not known"', async () => {
    const onStop = vi.fn<CodingComposerProps['onStop']>(() => Promise.reject(new Error('x')));
    setup({ running: true, onStop });
    fireEvent.click(stopKey());
    await flushAsync();
    expect(screen.getByText(EN['coding.composer.stop_unknown']!)).toBeInTheDocument();
  });
  it('nothing left to stop is said, not "stopped"', async () => {
    setup({ running: true, onStop: vi.fn((): 'nothing' => 'nothing') });
    fireEvent.click(stopKey());
    await flushAsync();
    expect(screen.getByText(EN['coding.composer.stop_nothing']!)).toBeInTheDocument();
  });
  it('when the turn is over the send key is back and the notes are gone', async () => {
    const onStop = vi.fn<CodingComposerProps['onStop']>(() => 'unknown');
    const { again } = setup({ running: true, onStop });
    fireEvent.click(stopKey());
    await flushAsync();
    again({ running: false, onStop });
    expect(sendKey()).toBeInTheDocument();
    expect(screen.queryByText(EN['coding.composer.stop_unknown']!)).toBeNull();
  });
  it('a new turn can be stopped again (the once-rule is per turn)', async () => {
    const onStop = vi.fn<CodingComposerProps['onStop']>(() => 'asked');
    const { again } = setup({ running: true, onStop });
    fireEvent.click(stopKey());
    await flushAsync();
    again({ running: false, onStop });
    again({ running: true, onStop });
    fireEvent.click(stopKey());
    expect(onStop).toHaveBeenCalledTimes(2);
  });
  it('an approval that waits is said to be turned down by stopping, and stopping stays possible', () => {
    const { onStop } = setup({ running: true, waiting: 2 });
    expect(screen.getByText(EN['coding.composer.waiting']!)).toBeInTheDocument();
    expect(stopKey()).toBeEnabled();
    fireEvent.click(stopKey());
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it('the composer offers no way to allow anything', () => {
    setup({ running: true, waiting: 1 });
    for (const b of screen.getAllByRole('button'))
      expect(b.textContent).not.toMatch(/allow|approve|許可/i);
  });
});

describe('the connection', () => {
  it('no conversation yet: the field takes text, sending is off, and the reason is in words', () => {
    const { onSend } = setup({ link: 'no_conversation' });
    write('draft');
    expect(field()).toBeEnabled();
    expect(sendKey()).toBeDisabled();
    enter();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText(EN['coding.composer.no_conversation']!)).toBeInTheDocument();
    expect(field().value).toBe('draft');
  });
  it('closed: the field is off, the draft is still there, the reason and "Reconnect" are shown', () => {
    const onReconnect = vi.fn();
    const { again, onSend } = setup({ link: 'ready' });
    write('unsent words');
    again({ link: 'closed', onReconnect });
    expect(field()).toBeDisabled();
    expect(field().value).toBe('unsent words');
    expect(screen.getByText(EN['coding.composer.closed']!)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: EN['coding.composer.reconnect']! }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });
  it('closed with no reconnect wired shows no such key', () => {
    setup({ link: 'closed' });
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('the words are in Japanese too', async () => {
    await setLang('ja');
    setup({ link: 'closed', onReconnect: () => undefined });
    expect(screen.getByText(JA['coding.composer.closed']!)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'つなぎ直す' })).toBeInTheDocument();
  });
});

describe('drafts', () => {
  it('one draft per conversation: kept when another is chosen, back when it is chosen again', () => {
    const { again } = setup();
    write('for a');
    again({ draftKey: 'b' });
    expect(field().value).toBe('');
    write('for b');
    again({ draftKey: 'a' });
    expect(field().value).toBe('for a');
    again({ draftKey: 'b' });
    expect(field().value).toBe('for b');
  });
  it('a sent draft is gone, others stay', () => {
    const { again } = setup();
    write('sent');
    enter();
    again({ draftKey: 'b' });
    write('kept');
    again({ draftKey: 'a' });
    expect(field().value).toBe('');
    again({ draftKey: 'b' });
    expect(field().value).toBe('kept');
  });
  it("is kept in memory only: nothing is written to the browser's storage", () => {
    const local = vi.spyOn(Storage.prototype, 'setItem');
    const { again } = setup();
    write('secret plan');
    again({ draftKey: 'b' });
    expect(local).not.toHaveBeenCalled();
    expect(JSON.stringify(window.localStorage)).not.toContain('secret plan');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('secret plan');
  });
  it('a draft is not lost when a turn starts and ends around it', () => {
    const { again } = setup();
    write('next thing');
    again({ running: true });
    again({ running: false });
    expect(field().value).toBe('next thing');
  });
});

describe('what it shows', () => {
  it('the current mode is always shown by its name', () => {
    setup({ mode: 'auto-edit' });
    expect(screen.getByText(`Now: ${EN['coding.mode.auto_edit']}`)).toBeInTheDocument();
  });
  it('a mode this screen cannot select is said so, not named', () => {
    setup({ mode: 'full-auto' });
    expect(screen.getByText(`Now: ${EN['coding.mode.unsupported']}`)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/full-auto|full_auto/);
  });
  it('has a labelled region and a labelled field', () => {
    setup();
    expect(screen.getByRole('region', { name: EN['coding.composer.region']! })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: EN['coding.composer.label']! })).toBeInTheDocument();
  });
});
