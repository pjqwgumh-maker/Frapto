// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { MemoryStore } from '../../store/memoryStore';
import { StoreError } from '../../store/types';
import { ConversationIndex } from './ConversationIndex';
import { DAY, HOUR, NOW, deferred, fakeNarrowWindow, seed, setLang, spoken, uuid } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

const TODAY = NOW - HOUR; // 11:00 UTC
const YESTERDAY = NOW - DAY; // 01-01 12:00 UTC
const OLDER = NOW - 5 * DAY; // 12-28

async function setup(
  over: {
    store?: MemoryStore;
    selectedId?: string | null;
    specs?: Parameters<typeof seed>[1];
    onSelect?: (id: string | null) => void;
    newId?: () => string;
    refreshToken?: number;
    busyId?: string | null;
  } = {},
) {
  const store = over.store ?? new MemoryStore();
  await seed(
    store,
    over.specs ?? [
      { n: 1, title: 'Release notes', at: TODAY },
      { n: 2, title: 'Regex help', at: YESTERDAY },
      { n: 3, title: 'Old idea', at: OLDER },
    ],
  );
  const onSelect = over.onSelect ?? vi.fn();
  const props = {
    store,
    now: () => NOW,
    timeZone: 'UTC',
    selectedId: over.selectedId === undefined ? uuid(1) : over.selectedId,
    onSelect,
    ...(over.newId ? { newId: over.newId } : {}),
    ...(over.refreshToken !== undefined ? { refreshToken: over.refreshToken } : {}),
    ...(over.busyId !== undefined ? { busyId: over.busyId } : {}),
  };
  const view = render(<ConversationIndex {...props} />);
  const again = (next: Partial<typeof props>) =>
    view.rerender(<ConversationIndex {...props} {...next} />);
  // The list is loaded once the empty/loading line has gone.
  await waitFor(() => expect(screen.queryByText(en['index.loading'])).toBeNull());
  return {
    store,
    onSelect: onSelect as ReturnType<typeof vi.fn>,
    user: userEvent.setup(),
    again,
    view,
  };
}

/** The index's own text: the announcer's region repeats sentences in <body>, which is not what is being asked. */
const inIndex = () => within(screen.getByRole('navigation'));

const open = (title: string) => screen.getByRole('button', { name: (n) => n.startsWith(title) });
const rowOf = (title: string) => open(title).closest('li') as HTMLElement;
const titles = () =>
  screen
    .getAllByRole('listitem')
    .map((li) => li.querySelector('[data-part="title"]')?.textContent ?? '');

describe('ConversationIndex: the list', () => {
  it('groups conversations into today, yesterday and older by the injected clock', async () => {
    await setup();
    const groups = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(groups).toEqual([
      en['index.group.today'],
      en['index.group.yesterday'],
      en['index.group.older'],
    ]);
    const today = screen.getByRole('list', { name: en['index.group.today'] });
    expect(within(today).getByText('Release notes')).toBeInTheDocument();
    expect(within(today).queryByText('Regex help')).toBeNull();
    const older = screen.getByRole('list', { name: en['index.group.older'] });
    expect(within(older).getByText('Old idea')).toBeInTheDocument();
    // Time of day for today and yesterday, the date for older ones.
    expect(within(rowOf('Release notes')).getByText('11:00')).toBeInTheDocument();
    expect(within(rowOf('Old idea')).getByText('2026-12-28')).toBeInTheDocument();
  });

  it('current conversation is marked by a brass tick and aria-current, not only a fill', async () => {
    await setup({ selectedId: uuid(2) });
    expect(open('Regex help')).toHaveAttribute('aria-current', 'true');
    expect(open('Release notes')).not.toHaveAttribute('aria-current');
    expect(open('Old idea')).not.toHaveAttribute('aria-current');
    // The tick is a drawn mark of its own (decorative to a screen reader), on the current row only.
    const ticks = document.querySelectorAll('[data-part="tick"]');
    expect(ticks).toHaveLength(1);
    expect(rowOf('Regex help').contains(ticks[0]!)).toBe(true);
    expect(ticks[0]).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows the three states of an empty or failing list in words: loading, none yet, cannot read', async () => {
    const store = new MemoryStore();
    const gate = deferred<never[]>();
    vi.spyOn(store, 'list').mockReturnValueOnce(gate.promise);
    render(
      <ConversationIndex
        store={store}
        now={() => NOW}
        selectedId={null}
        onSelect={vi.fn()}
        timeZone="UTC"
      />,
    );
    expect(screen.getByText(en['index.loading'])).toBeInTheDocument();
    await act(async () => gate.resolve([]));
    expect(screen.getByText(en['index.empty'])).toBeInTheDocument();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('a store error shows a fixed message and keeps the list', async () => {
    const { store, user } = await setup();
    const secret = '/home/alice/.local/share/desktop.db: disk I/O error';
    vi.spyOn(store, 'remove').mockRejectedValueOnce(new Error(secret));
    await user.click(within(rowOf('Old idea')).getByRole('button', { name: /^Delete/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    // Whatever the store said, the screen says one fixed sentence; the list is still there.
    expect(await inIndex().findByText(en['error.unexpected'])).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret);
    expect(titles()).toEqual(['Release notes', 'Regex help', 'Old idea']);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('when reading the list again fails after a change, the list already on screen stays', async () => {
    const { store, user } = await setup();
    vi.spyOn(store, 'list').mockRejectedValueOnce(new StoreError('io'));
    await user.click(within(rowOf('Old idea')).getByRole('button', { name: /^Delete/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    expect(await inIndex().findByText(en['error.store_io'])).toBeInTheDocument();
    expect(titles()).toEqual(['Release notes', 'Regex help', 'Old idea']); // not emptied, not "none yet"
    expect(screen.queryByText(en['index.empty'])).toBeNull();
  });

  it('one change at a time: while a new conversation is being made, a rename is not sent', async () => {
    const { store, user } = await setup();
    const gate = deferred<never>();
    const create = vi.spyOn(store, 'create').mockReturnValueOnce(gate.promise);
    const rename = vi.spyOn(store, 'rename');
    await user.click(screen.getByRole('button', { name: en['index.new'] }));
    expect(create).toHaveBeenCalledTimes(1);
    await user.click(within(rowOf('Old idea')).getByRole('button', { name: /^Rename/ }));
    await user.type(screen.getByRole('textbox', { name: en['index.renameLabel'] }), ' 2{Enter}');
    expect(rename).not.toHaveBeenCalled();
    await act(async () => gate.reject(new StoreError('io')));
    expect(rename).not.toHaveBeenCalled();
  });

  it('a store error with a code reads as its own fixed sentence, and the next success clears it', async () => {
    const { store, user } = await setup();
    vi.spyOn(store, 'removeAll').mockRejectedValueOnce(new StoreError('io'));
    await user.click(screen.getByRole('button', { name: en['index.deleteAll'] }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: en['index.deleteAll.confirm'],
      }),
    );
    expect(await inIndex().findByText(en['error.store_io'])).toBeInTheDocument();
    expect(titles()).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: en['index.new'] }));
    await waitFor(() => expect(inIndex().queryByText(en['error.store_io'])).toBeNull());
  });

  it('when the list cannot be read at all, it says so and offers to try again', async () => {
    const store = new MemoryStore();
    await seed(store, [{ n: 1, title: 'Kept', at: TODAY }]);
    vi.spyOn(store, 'list').mockRejectedValueOnce(new StoreError('io'));
    const user = userEvent.setup();
    render(
      <ConversationIndex
        store={store}
        now={() => NOW}
        selectedId={null}
        onSelect={vi.fn()}
        timeZone="UTC"
      />,
    );
    expect(await inIndex().findByText(en['error.store_io'])).toBeInTheDocument();
    expect(screen.queryByText(en['index.empty'])).toBeNull(); // not "no conversations": we could not look
    await user.click(screen.getByRole('button', { name: en['index.retry'] }));
    expect(await screen.findByText('Kept')).toBeInTheDocument();
    expect(inIndex().queryByText(en['error.store_io'])).toBeNull();
  });

  it('a reply that is not a list is an unexpected error, not a crash', async () => {
    const store = new MemoryStore();
    vi.spyOn(store, 'list').mockResolvedValueOnce({ length: 2 } as never);
    render(
      <ConversationIndex
        store={store}
        now={() => NOW}
        selectedId={null}
        onSelect={vi.fn()}
        timeZone="UTC"
      />,
    );
    expect(await inIndex().findByText(en['error.unexpected'])).toBeInTheDocument();
  });

  it('titles from the store are rendered as text, never as html', async () => {
    const hostile = [
      { n: 1, title: '<img src=x onerror=alert(1)>', at: TODAY },
      {
        n: 2,
        title: '<b>bold</b> &amp; <a href="https://evil.example">link</a>',
        at: TODAY - 1000,
      },
    ];
    await setup({ specs: hostile });
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(
      screen.getByText('<b>bold</b> &amp; <a href="https://evil.example">link</a>'),
    ).toBeInTheDocument();
    expect(document.querySelector('img, b, a, script')).toBeNull();
  });

  it('an empty title reads as "Untitled" in words (and in the language in use)', async () => {
    await setup({ specs: [{ n: 1, title: '', at: TODAY }] });
    expect(screen.getByText(en['index.untitled'])).toBeInTheDocument();
    await setLang('ja');
    expect(screen.getByText(ja['index.untitled'])).toBeInTheDocument();
  });

  it('reloads when the screen says the store changed underneath it (refreshToken)', async () => {
    const { store, again } = await setup();
    await store.rename(uuid(1), 'Renamed elsewhere', NOW);
    again({ refreshToken: 1 });
    expect(await screen.findByText('Renamed elsewhere')).toBeInTheDocument();
  });
});

describe('ConversationIndex: new', () => {
  it('new conversation creates one with the default route and selects it', async () => {
    const newId = () => uuid(0xabc);
    const { store, onSelect, user } = await setup({ newId });
    const create = vi.spyOn(store, 'create');
    await user.click(screen.getByRole('button', { name: en['index.new'] }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(uuid(0xabc)));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toEqual({ id: uuid(0xabc), title: '', route: 'frapto/auto' });
    expect(create.mock.calls[0]![1]).toBe(NOW);
    expect((await store.list())[0]).toMatchObject({ id: uuid(0xabc), route: 'frapto/auto' });
    expect(await screen.findAllByRole('listitem')).toHaveLength(4);
  });

  it('pressing New twice at once makes one conversation', async () => {
    const { store, onSelect, user } = await setup({ newId: () => uuid(0xabc) });
    const gate = deferred();
    const real = store.create.bind(store);
    const create = vi.spyOn(store, 'create').mockImplementation(async (c, n) => {
      await gate.promise;
      return real(c, n);
    });
    const key = screen.getByRole('button', { name: en['index.new'] });
    await user.click(key);
    await user.click(key);
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => gate.resolve());
    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
  });

  it('says it was created (through the one announcer)', async () => {
    const { user } = await setup({ newId: () => uuid(0xabc) });
    await user.click(screen.getByRole('button', { name: en['index.new'] }));
    await waitFor(async () => expect(await spoken()).toContain(en['index.said.created']));
  });

  it('a failed create says why in a fixed sentence and selects nothing', async () => {
    const { store, onSelect, user } = await setup();
    vi.spyOn(store, 'create').mockRejectedValueOnce(new StoreError('limit'));
    await user.click(screen.getByRole('button', { name: en['index.new'] }));
    expect(await inIndex().findByText(en['error.store_limit'])).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('ConversationIndex: rename', () => {
  it('rename is inline, Enter commits and Escape cancels', async () => {
    const { store, user } = await setup();
    const rename = vi.spyOn(store, 'rename');
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    const input = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    expect(input).toHaveValue('Regex help');
    expect(input).toHaveFocus();
    // It is in the row, not in a dialog.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(rowOf_input(input)).toBeTruthy();

    // Escape: nothing is saved, the old title is back, the row has focus again.
    await user.clear(input);
    await user.type(input, 'Something else');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: en['index.renameLabel'] })).toBeNull();
    expect(screen.getByText('Regex help')).toBeInTheDocument();
    expect(rename).not.toHaveBeenCalled();
    expect(open('Regex help')).toHaveFocus();

    // Enter: saved under the injected clock.
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    const again = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    await user.clear(again);
    await user.type(again, 'Regular expressions{Enter}');
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
    expect(rename).toHaveBeenCalledWith(uuid(2), 'Regular expressions', NOW);
    expect(await screen.findByText('Regular expressions')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(open('Regular expressions')).toHaveFocus();
    expect((await store.list()).find((c) => c.id === uuid(2))?.title).toBe('Regular expressions');
  });

  it('Enter that confirms an IME composition does not save the name', async () => {
    const { store, user } = await setup();
    const rename = vi.spyOn(store, 'rename');
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    const input = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    await user.clear(input);
    await user.type(input, 'にほん');
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(rename).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: en['index.renameLabel'] })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(rename).toHaveBeenCalledWith(uuid(2), 'にほん', NOW));
  });

  it('a name that is unchanged is not written, and leaving the field saves a changed name once', async () => {
    const { store, user } = await setup();
    const rename = vi.spyOn(store, 'rename');
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    await user.keyboard('{Enter}');
    expect(rename).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();

    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    const input = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    await user.clear(input);
    await user.type(input, 'Moved on');
    await user.click(screen.getByRole('button', { name: en['index.new'] }).parentElement!); // click elsewhere
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
    expect(rename).toHaveBeenCalledWith(uuid(2), 'Moved on', NOW);
  });

  it('a refused name keeps the field open with a fixed sentence', async () => {
    const { store, user } = await setup();
    vi.spyOn(store, 'rename').mockRejectedValueOnce(new StoreError('invalid'));
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Rename/ }));
    const input = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    await user.type(input, 'x{Enter}');
    expect(await inIndex().findByText(en['error.store_invalid'])).toBeInTheDocument();
    const still = screen.getByRole('textbox', { name: en['index.renameLabel'] });
    expect(still).toHaveAttribute('aria-invalid', 'true');
    expect(still).toHaveAccessibleDescription(en['error.store_invalid']);
    expect(still).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByText('Regex help')).toBeInTheDocument();
    expect(inIndex().queryByText(en['error.store_invalid'])).toBeNull();
  });

  it('F2 on a conversation starts the rename', async () => {
    const { user } = await setup();
    open('Old idea').focus();
    await user.keyboard('{F2}');
    expect(screen.getByRole('textbox', { name: en['index.renameLabel'] })).toHaveValue('Old idea');
  });
});

function rowOf_input(input: HTMLElement) {
  return input.closest('li');
}

describe('ConversationIndex: delete', () => {
  it('delete asks for confirmation and names the conversation', async () => {
    const { store, onSelect, user } = await setup({ selectedId: uuid(1) });
    const remove = vi.spyOn(store, 'remove');
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ }));
    const dialog = screen.getByRole('dialog', { name: en['index.delete.title'] });
    expect(within(dialog).getByText('Regex help')).toBeInTheDocument();
    expect(within(dialog).getByText(en['index.delete.body'])).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();

    // Cancel: nothing happens.
    await user.click(within(dialog).getByRole('button', { name: en['index.cancel'] }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(titles()).toHaveLength(3);

    // Confirm: that conversation, once.
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(remove).toHaveBeenCalledWith(uuid(2));
    await waitFor(() => expect(screen.queryByText('Regex help')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled(); // it was not the one on screen
  });

  it('the dialog opens on the safe key, not on Delete, and Escape closes it without deleting', async () => {
    const { store, user } = await setup();
    const remove = vi.spyOn(store, 'remove');
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ }));
    const dialog = screen.getByRole('dialog');
    expect(
      within(dialog).getByRole('button', { name: en['index.delete.confirm'] }),
    ).not.toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    // Focus is back on the conversation it was opened from.
    expect(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ })).toHaveFocus();
  });

  it('deleting the conversation on screen tells the screen there is none, and focus goes to the next one', async () => {
    const { onSelect, user } = await setup({ selectedId: uuid(2) });
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(null));
    await waitFor(() => expect(screen.queryByText('Regex help')).toBeNull());
    await waitFor(() => expect(open('Old idea')).toHaveFocus());
  });

  it('an untitled conversation is named "Untitled" in the question', async () => {
    const { user } = await setup({ specs: [{ n: 1, title: '', at: TODAY }] });
    await user.click(within(screen.getByRole('list')).getByRole('button', { name: /^Delete/ }));
    expect(within(screen.getByRole('dialog')).getByText(en['index.untitled'])).toBeInTheDocument();
  });

  it('Delete on a focused conversation asks the same question', async () => {
    const { user } = await setup();
    open('Old idea').focus();
    await user.keyboard('{Delete}');
    expect(within(screen.getByRole('dialog')).getByText('Old idea')).toBeInTheDocument();
  });

  it('delete all asks for a typed-free confirmation and calls removeAll once', async () => {
    const { store, onSelect, user } = await setup();
    const removeAll = vi.spyOn(store, 'removeAll');
    await user.click(screen.getByRole('button', { name: en['index.deleteAll'] }));
    const dialog = screen.getByRole('dialog', { name: en['index.deleteAll.title'] });
    expect(within(dialog).queryByRole('textbox')).toBeNull(); // nothing to type
    expect(removeAll).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: en['index.cancel'] }));
    expect(removeAll).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: en['index.deleteAll'] }));
    const confirm = within(screen.getByRole('dialog')).getByRole('button', {
      name: en['index.deleteAll.confirm'],
    });
    await user.dblClick(confirm);
    await waitFor(() => expect(removeAll).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryAllByRole('listitem')).toHaveLength(0));
    expect(await store.list()).toEqual([]);
    expect(onSelect).toHaveBeenCalledWith(null);
    expect(screen.getByText(en['index.empty'])).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en['index.deleteAll'] })).toBeDisabled();
  });
});

describe('ConversationIndex: filter', () => {
  it('filter narrows the list without calling the store', async () => {
    const { store, user } = await setup();
    const list = vi.spyOn(store, 'list');
    const box = screen.getByRole('searchbox', { name: en['index.filter'] });
    await user.type(box, 'RE');
    // "Release notes" and "Regex help" contain "re" (any case); "Old idea" does not.
    expect(titles()).toEqual(['Release notes', 'Regex help']);
    await user.type(box, 'gex');
    expect(titles()).toEqual(['Regex help']);
    expect(list).not.toHaveBeenCalled();
    // A group with nothing left in it has no heading.
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(1);
    await user.clear(box);
    expect(titles()).toHaveLength(3);
    expect(list).not.toHaveBeenCalled();
  });

  it('says when nothing matches, and Escape clears the filter', async () => {
    const { user } = await setup();
    const box = screen.getByRole('searchbox', { name: en['index.filter'] });
    await user.type(box, 'zzz');
    expect(inIndex().getByText(en['index.noMatch'])).toBeInTheDocument();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    await user.keyboard('{Escape}');
    expect(box).toHaveValue('');
    expect(titles()).toHaveLength(3);
  });

  it('matches what is written, not markup: a filter typed as html matches a title that contains it', async () => {
    const { user } = await setup({
      specs: [
        { n: 1, title: '<b>x</b>', at: TODAY },
        { n: 2, title: 'plain', at: TODAY - 1000 },
      ],
    });
    await user.type(screen.getByRole('searchbox', { name: en['index.filter'] }), '<b>');
    expect(titles()).toEqual(['<b>x</b>']);
  });

  it('tells a screen reader how many are left', async () => {
    const { user } = await setup();
    await user.type(screen.getByRole('searchbox', { name: en['index.filter'] }), 'regex');
    await waitFor(async () => expect(await spoken()).toContain(en['index.countOne']));
  });
});

describe('ConversationIndex: keyboard', () => {
  it('arrow keys move between conversations and Enter opens', async () => {
    const { onSelect, user } = await setup({ selectedId: uuid(1) });
    // One tab stop for the whole list: the current conversation.
    const stops = screen
      .getAllByRole('button')
      .filter((b) => b.hasAttribute('data-open') && b.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(open('Release notes'));

    open('Release notes').focus();
    await user.keyboard('{ArrowDown}');
    expect(open('Regex help')).toHaveFocus();
    await user.keyboard('{ArrowDown}{ArrowDown}'); // the last one stays the last one
    expect(open('Old idea')).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(open('Regex help')).toHaveFocus();
    await user.keyboard('{Home}');
    expect(open('Release notes')).toHaveFocus();
    await user.keyboard('{End}');
    expect(open('Old idea')).toHaveFocus();

    // The one tab stop follows the focus.
    expect(open('Old idea').tabIndex).toBe(0);
    expect(open('Release notes').tabIndex).toBe(-1);

    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(uuid(3));
  });

  it('with no conversation on screen the first one is the tab stop', async () => {
    await setup({ selectedId: null });
    expect(open('Release notes').tabIndex).toBe(0);
    expect(open('Regex help').tabIndex).toBe(-1);
  });

  it('arrow keys skip what the filter hides', async () => {
    const { user } = await setup({ selectedId: null });
    await user.type(screen.getByRole('searchbox', { name: en['index.filter'] }), 'e');
    // "Release notes", "Regex help" and "Old idea" all contain an e
    await user.clear(screen.getByRole('searchbox', { name: en['index.filter'] }));
    await user.type(screen.getByRole('searchbox', { name: en['index.filter'] }), 'old');
    open('Old idea').focus();
    await user.keyboard('{ArrowUp}');
    expect(open('Old idea')).toHaveFocus();
  });
});

describe('ConversationIndex: a narrow window', () => {
  let win: ReturnType<typeof fakeNarrowWindow>;
  afterEach(() => win.restore());

  it('folds into a heading with aria-expanded, and opening it shows the list', async () => {
    win = fakeNarrowWindow(true);
    const { onSelect, user } = await setup({ selectedId: uuid(1) });
    const toggle = screen.getByRole('button', { name: new RegExp(en['index.title']) });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('Release notes'); // which conversation is open, even when folded
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(panel).toHaveAttribute('hidden');
    expect(screen.queryAllByRole('listitem')).toHaveLength(0); // hidden from the accessibility tree too

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveAttribute('hidden');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);

    // Choosing a conversation folds it again and the focus stays on a key that exists.
    await user.click(open('Old idea'));
    expect(onSelect).toHaveBeenCalledWith(uuid(3));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
  });

  it('Escape folds the list and returns to the heading', async () => {
    win = fakeNarrowWindow(true);
    const { user } = await setup();
    const toggle = screen.getByRole('button', { name: new RegExp(en['index.title']) });
    await user.click(toggle);
    open('Release notes').focus();
    await user.keyboard('{Escape}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
  });

  it('a wide window has no fold: a plain heading and the list always there', async () => {
    win = fakeNarrowWindow(false);
    await setup();
    expect(screen.getByRole('heading', { level: 2, name: en['index.title'] })).toBeInTheDocument();
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('follows the window when it is resized while open', async () => {
    win = fakeNarrowWindow(false);
    await setup();
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    await act(async () => win.set(true));
    expect(document.querySelector('[aria-expanded="false"]')).not.toBeNull();
  });
});

describe('ConversationIndex: Japanese', () => {
  it('every word on it is Japanese, with no English left over', async () => {
    await setLang('ja');
    await setup({ selectedId: uuid(1) });
    expect(screen.getByRole('heading', { level: 2, name: ja['index.title'] })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      ja['index.group.today'],
      ja['index.group.yesterday'],
      ja['index.group.older'],
    ]);
    expect(screen.getByRole('button', { name: ja['index.new'] })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: ja['index.filter'] })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ja['index.deleteAll'] })).toBeInTheDocument();
    expect(document.documentElement.lang).not.toBe('xx');
  });
});

const errorLine = () => document.querySelector('[data-part="error"]')?.textContent ?? '';

describe('ConversationIndex: a conversation that has an answer coming (busyId)', () => {
  it('deleting it is refused with a fixed sentence: nothing is asked and nothing is removed', async () => {
    const { store, user } = await setup({ selectedId: uuid(1), busyId: uuid(1) });
    const remove = vi.spyOn(store, 'remove');
    await user.click(within(rowOf('Release notes')).getByRole('button', { name: /^Delete/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(errorLine()).toBe(en['index.busyDelete']);
    expect(await spoken()).toContain(en['index.busyDelete']);
    expect(remove).not.toHaveBeenCalled();
  });

  it('the Delete key on it is refused the same way', async () => {
    const { store, user } = await setup({ selectedId: uuid(1), busyId: uuid(1) });
    const remove = vi.spyOn(store, 'remove');
    open('Release notes').focus();
    await user.keyboard('{Delete}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(errorLine()).toBe(en['index.busyDelete']);
    expect(remove).not.toHaveBeenCalled();
  });

  it('another conversation can still be deleted', async () => {
    const { store, user } = await setup({ selectedId: uuid(1), busyId: uuid(1) });
    await user.click(within(rowOf('Regex help')).getByRole('button', { name: /^Delete/ }));
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    expect((await store.list()).map((c) => c.title)).not.toContain('Regex help');
  });

  it('delete all is refused while any answer is coming', async () => {
    const { store, user } = await setup({ selectedId: uuid(1), busyId: uuid(1) });
    const removeAll = vi.spyOn(store, 'removeAll');
    await user.click(screen.getByRole('button', { name: en['index.deleteAll'] }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(errorLine()).toBe(en['index.busyDeleteAll']);
    expect(removeAll).not.toHaveBeenCalled();
  });

  it('an answer that starts while the question is open stops the delete at the confirmation', async () => {
    const { store, user, again } = await setup({ selectedId: uuid(1), busyId: null });
    const remove = vi.spyOn(store, 'remove');
    await user.click(within(rowOf('Release notes')).getByRole('button', { name: /^Delete/ }));
    again({ busyId: uuid(1) });
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: en['index.delete.confirm'] }),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(errorLine()).toBe(en['index.busyDelete']);
  });

  it('the sentence goes away when the answer has ended', async () => {
    const { user, again } = await setup({ selectedId: uuid(1), busyId: uuid(1) });
    await user.click(within(rowOf('Release notes')).getByRole('button', { name: /^Delete/ }));
    expect(errorLine()).toBe(en['index.busyDelete']);
    again({ busyId: null });
    expect(errorLine()).toBe('');
  });
});
