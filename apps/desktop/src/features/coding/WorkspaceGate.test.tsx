// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { WorkspaceGate, type OpenedFolder } from './WorkspaceGate';
import { WorkspaceError } from './workspaceApi';
import { fakeWorkspaceApi, folder, type FakeScript } from './testkit.workspaceApi';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;

async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}
beforeEach(async () => {
  await setLang('en');
});

function mount(script: FakeScript = {}) {
  const api = fakeWorkspaceApi(script);
  const opened: OpenedFolder[] = [];
  const view = render(<WorkspaceGate api={api} onOpen={(f) => opened.push(f)} />);
  return { api, opened, ...view };
}
const actions = (c: HTMLElement) => within(c.querySelector<HTMLElement>('.fd-gate__actions')!);
/** The heading, once the first look (Node.js, the list) is over. */
const title = async () => {
  const h = await screen.findByRole('heading', { level: 1 });
  await waitFor(() => expect(h).not.toHaveTextContent(EN['coding.gate.checking_title']!));
  return h;
};

describe('Node.js comes first', () => {
  it.each([
    ['is missing', { ok: false }],
    ['is too old', { ok: false, major: 20 }],
    ['does not answer', new WorkspaceError('io')],
  ] as const)('when it %s the gate says so, before any folder is asked for', async (_n, node) => {
    const { api, container, opened } = mount({ node, saved: [folder('/home/a/blog')] });
    expect(await title()).toHaveTextContent(EN['coding.gate.node_title']!);
    expect(container.textContent).toContain(EN['coding.gate.node_body']!);
    expect(container.textContent).toContain(EN['coding.gate.node_need']!);
    // nothing else was asked: no list, no folder window, and nothing was started (the API has no start)
    expect(api.calls).toEqual(['nodeCheck']);
    expect(screen.queryByRole('button', { name: EN['coding.gate.pick']! })).toBeNull();
    expect(container.textContent).not.toContain('blog');
    expect(opened).toEqual([]);
  });

  it('says what was found: nothing, or the old version', async () => {
    const a = mount({ node: { ok: false } });
    await title();
    expect(a.container.textContent).toContain(EN['coding.gate.node_have_none']!);
    a.unmount();
    const b = mount({ node: { ok: false, major: 20 } });
    await title();
    expect(b.container.textContent).toContain('Node.js 20 (older than needed)');
  });

  it('tells the person what to do next and offers no link, command or install', async () => {
    const { container } = mount({ node: { ok: false } });
    await title();
    expect(container.textContent).toContain(EN['coding.gate.node_next']!);
    expect(container.querySelector('a, [href], code, pre, input')).toBeNull();
    expect(container.textContent).not.toMatch(/https?:|npm |brew |apt |curl |winget|\$ /);
    // the one button looks again; it does not install
    const buttons = actions(container).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([EN['coding.gate.node_again']]);
  });

  it('Check again asks again, and moves on when Node.js is there now', async () => {
    const user = userEvent.setup();
    const script: FakeScript = { node: { ok: false } };
    const { api, container } = mount(script);
    await title();
    script.node = { ok: true, major: 22 };
    await user.click(screen.getByRole('button', { name: EN['coding.gate.node_again']! }));
    expect(await screen.findByRole('button', { name: EN['coding.gate.pick']! })).toBeVisible();
    expect(api.calls.filter((c) => c === 'nodeCheck')).toHaveLength(2);
    expect(container.textContent).not.toContain(EN['coding.gate.node_title']!);
  });

  it('is complete in Japanese', async () => {
    await setLang('ja');
    const { container } = mount({ node: { ok: false, major: 18 } });
    expect(await title()).toHaveTextContent(JA['coding.gate.node_title']!);
    expect(container.textContent).toContain(JA['coding.gate.node_need']!);
    expect(container.textContent).toContain('Node.js 18 (必要な版より古いです)');
    expect(container.textContent).toContain(JA['coding.gate.node_next']!);
  });
});

describe('no folder yet', () => {
  it('has exactly one button: choose a folder, the next step', async () => {
    const { container } = mount();
    expect(await title()).toHaveTextContent(EN['coding.gate.empty']!);
    const buttons = actions(container).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([EN['coding.gate.pick']]);
    expect(container.textContent).toContain(EN['coding.gate.empty_more']!);
    expect(container.querySelector('.fd-ws__recent')).toBeNull();
  });

  it('closing the folder window changes nothing', async () => {
    const user = userEvent.setup();
    const { api, opened } = mount({ picks: [null] });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await waitFor(() => expect(api.calls).toContain('pick'));
    expect(await title()).toHaveTextContent(EN['coding.gate.empty']!);
    expect(screen.getByRole('button', { name: EN['coding.gate.pick']! })).not.toHaveAttribute(
      'aria-busy',
    );
    expect(opened).toEqual([]);
  });

  it('there is no place to type a path: no text field of any kind, in any state', async () => {
    const user = userEvent.setup();
    const fields =
      'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], [role="searchbox"]';
    const states: FakeScript[] = [
      {},
      { saved: [folder('/a/one'), folder('/a/gone', { usable: false })] },
      { node: { ok: false } },
      { picks: [{ path: '/a/nogit', label: 'nogit' }], isGit: false },
      { picks: [new WorkspaceError('refused')] },
    ];
    for (const s of states) {
      const { container, unmount } = mount(s);
      await title();
      expect(container.querySelector(fields), JSON.stringify(s)).toBeNull();
      const pick = screen.queryByRole('button', { name: EN['coding.gate.pick']! });
      if (pick && s.picks) {
        await user.click(pick);
        await screen.findByRole('heading', { level: 1, name: /./ });
        await waitFor(() => expect(pick).not.toHaveAttribute('aria-busy'));
        expect(container.querySelector(fields), JSON.stringify(s)).toBeNull();
      }
      unmount();
    }
  });
});

describe('a folder that is chosen', () => {
  it('a Git folder opens at once, with exactly the text the shell gave', async () => {
    const user = userEvent.setup();
    const path = '/home/a/pro\u202Ej';
    const { api, opened } = mount({ picks: [{ path, label: 'proj' }], isGit: true });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toEqual({ path, label: 'proj', isGit: true });
    expect(api.calls).toEqual(['nodeCheck', 'list', 'pick', `check:${path}`, `touch:${path}`]);
  });

  it('a folder that is not under Git shows the fixed sentence and waits for a yes', async () => {
    const user = userEvent.setup();
    const { container, opened } = mount({
      picks: [{ path: '/home/a/notes', label: 'notes' }],
      isGit: false,
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    expect(await title()).toHaveTextContent(EN['coding.gate.non_git_title']!);
    expect(container.textContent).toContain(EN['coding.notice.not_git']!);
    expect(container.textContent).toContain('/home/a/notes');
    expect(opened).toEqual([]);
    await user.click(screen.getByRole('button', { name: EN['coding.gate.continue']! }));
    await waitFor(() =>
      expect(opened).toEqual([{ path: '/home/a/notes', label: 'notes', isGit: false }]),
    );
  });

  it('the not-Git sentence is the spec sentence, in both languages', async () => {
    expect(JA['coding.notice.not_git']).toMatch(
      /^元に戻せるのは Frapto のチェックポイントのみです/,
    );
    expect(EN['coding.notice.not_git']).toMatch(/^Only Frapto checkpoints can be undone\./);
    const user = userEvent.setup();
    await setLang('ja');
    const { container } = mount({ picks: [{ path: '/n', label: 'n' }], isGit: false });
    await user.click(await screen.findByRole('button', { name: JA['coding.gate.pick']! }));
    expect(await title()).toHaveTextContent(JA['coding.gate.non_git_title']!);
    expect(container.textContent).toContain(JA['coding.notice.not_git']!);
  });

  it('"Choose another folder" from the not-Git page opens the folder window again', async () => {
    const user = userEvent.setup();
    const { api, opened } = mount({
      picks: [
        { path: '/n', label: 'n' },
        { path: '/g', label: 'g' },
      ],
      isGit: (p) => p === '/g',
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.choose_other']! }));
    await waitFor(() => expect(opened).toEqual([{ path: '/g', label: 'g', isGit: true }]));
    expect(api.calls.filter((c) => c === 'pick')).toHaveLength(2);
  });

  it('a second press while the window is open does not open a second window', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const pickGate = new Promise<void>((r) => (release = r));
    const { api } = mount({ pickGate, picks: [null] });
    const key = await screen.findByRole('button', { name: EN['coding.gate.pick']! });
    await user.click(key);
    await user.click(key);
    await user.click(key);
    expect(api.calls.filter((c) => c === 'pick')).toHaveLength(1);
    expect(key).toHaveAttribute('aria-busy', 'true');
    release();
    await waitFor(() => expect(key).not.toHaveAttribute('aria-busy'));
  });

  it('a result that arrives after the screen went away opens nothing', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const pickGate = new Promise<void>((r) => (release = r));
    const { opened, unmount, api } = mount({ pickGate, picks: [{ path: '/g', label: 'g' }] });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    unmount();
    release();
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(opened).toEqual([]);
    expect(api.calls.some((c) => c.startsWith('check:') || c.startsWith('touch:'))).toBe(false);
  });

  it('when saving the list fails the folder still opens (the list is a convenience)', async () => {
    const user = userEvent.setup();
    const { opened } = mount({
      picks: [{ path: '/g', label: 'g' }],
      touch: () => new WorkspaceError('io'),
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await waitFor(() => expect(opened).toHaveLength(1));
  });

  it('opens once, whatever happens to the screen afterwards', async () => {
    const user = userEvent.setup();
    const { opened } = mount({ picks: [{ path: '/g', label: 'g' }] });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await waitFor(() => expect(opened).toHaveLength(1));
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(opened).toHaveLength(1);
  });
});

describe('a folder that is refused', () => {
  const cases: [string, WorkspaceError, string[]][] = [
    [
      'a protected place (the top of a drive, the home folder, the system, Frapto itself)',
      new WorkspaceError('refused'),
      ['coding.gate.refused', 'coding.gate.refused_more'],
    ],
    ['a folder that is gone', new WorkspaceError('not_found'), ['coding.gate.refused_missing']],
    ['a name that cannot be used', new WorkspaceError('invalid'), ['coding.gate.refused_unusable']],
    ['a name that is too long', new WorkspaceError('too_large'), ['coding.gate.refused_unusable']],
    ['a folder window that did not open', new WorkspaceError('io'), ['coding.gate.refused_failed']],
  ];
  it.each(cases)('%s gets its own sentence, in English and Japanese', async (_n, err, keys) => {
    for (const lang of ['en', 'ja'] as const) {
      await setLang(lang);
      const words = lang === 'en' ? EN : JA;
      const user = userEvent.setup();
      const { container, opened, unmount } = mount({ picks: [err] });
      await user.click(await screen.findByRole('button', { name: words['coding.gate.pick']! }));
      expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(
        words['coding.gate.refused_title']!,
      );
      for (const k of keys) expect(container.textContent, `${lang} ${k}`).toContain(words[k]!);
      expect(opened).toEqual([]);
      // the next step is a button
      expect(
        screen.getByRole('button', { name: words['coding.gate.choose_other']! }),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it('the protected-places sentence names root, home, system and Frapto, and says a folder inside home is fine', () => {
    expect(EN['coding.gate.refused_more']).toMatch(/top of a drive/);
    expect(EN['coding.gate.refused_more']).toMatch(/home folder itself/);
    expect(EN['coding.gate.refused_more']).toMatch(/system/);
    expect(EN['coding.gate.refused_more']).toMatch(/Frapto/);
    expect(EN['coding.gate.refused_more']).toMatch(/inside your home folder is fine/);
  });

  it('a folder the shell refuses to check is refused, and nothing opens', async () => {
    const user = userEvent.setup();
    const { container, opened } = mount({
      picks: [{ path: '/g', label: 'g' }],
      check: () => new WorkspaceError('refused'),
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    expect(await title()).toHaveTextContent(EN['coding.gate.refused_title']!);
    expect(container.textContent).not.toContain('/g');
    expect(opened).toEqual([]);
  });

  it('an answer about Git that cannot be read is not an opening', async () => {
    const user = userEvent.setup();
    const { opened } = mount({
      picks: [{ path: '/g', label: 'g' }],
      isGit: new WorkspaceError('io') as unknown as boolean,
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    expect(await title()).toHaveTextContent(EN['coding.gate.refused_title']!);
    expect(opened).toEqual([]);
  });

  it('the refusal clears when the next folder is fine', async () => {
    const user = userEvent.setup();
    const { opened } = mount({
      picks: [new WorkspaceError('refused'), { path: '/g', label: 'g' }],
    });
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.pick']! }));
    await user.click(await screen.findByRole('button', { name: EN['coding.gate.choose_other']! }));
    await waitFor(() => expect(opened).toHaveLength(1));
  });
});

describe('folders used before', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => folder(`/w/p${i}`));

  it('shows the list with an Open and a Remove key for each, at most 20', async () => {
    const { container } = mount({ saved: many(20) });
    await title();
    const rows = container.querySelectorAll('.fd-ws__row');
    expect(rows).toHaveLength(20);
    expect(screen.getAllByRole('button', { name: /^Open the folder / })).toHaveLength(20);
    expect(screen.getAllByRole('button', { name: /^Remove from the list: / })).toHaveLength(20);
  });

  it('never draws more than 20 even if the shell sends more', async () => {
    const { container } = mount({ saved: many(25) });
    await title();
    expect(container.querySelectorAll('.fd-ws__row')).toHaveLength(20);
  });

  it('the pick key stays the first thing after the words; the list follows it', async () => {
    const { container } = mount({ saved: many(2) });
    await title();
    const pick = screen.getByRole('button', { name: EN['coding.gate.pick']! });
    const list = container.querySelector('.fd-ws__recent')!;
    expect(pick.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      within(list as HTMLElement).queryByRole('button', { name: EN['coding.gate.pick']! }),
    ).toBeNull();
  });

  it('Remove asks the shell to forget that one folder, and the row goes', async () => {
    const user = userEvent.setup();
    const { api, container } = mount({ saved: [folder('/w/a'), folder('/w/b')] });
    await title();
    await user.click(screen.getByRole('button', { name: 'Remove from the list: a' }));
    await waitFor(() => expect(container.querySelectorAll('.fd-ws__row')).toHaveLength(1));
    expect(api.calls).toContain('forget:/w/a');
    expect(api.calls).not.toContain('forget:/w/b');
    expect(container.textContent).toContain(EN['coding.gate.recent_forget_note']!);
    // focus lands on a key that is still there, not on the page
    expect(screen.getByRole('button', { name: EN['coding.gate.pick']! })).toHaveFocus();
  });

  it('Open checks the folder again: the shell is asked to save it (its check) before it opens', async () => {
    const user = userEvent.setup();
    const { api, opened } = mount({ saved: [folder('/w/a')], isGit: true });
    await title();
    await user.click(screen.getByRole('button', { name: 'Open the folder a' }));
    await waitFor(() => expect(opened).toEqual([{ path: '/w/a', label: 'a', isGit: true }]));
    const i = api.calls.indexOf('touch:/w/a');
    expect(i).toBeGreaterThan(-1);
    expect(api.calls.indexOf('check:/w/a')).toBeGreaterThan(i);
    expect(api.calls).not.toContain('pick');
  });

  it('a folder that does not pass the new check cannot be opened, and the list is read again', async () => {
    const user = userEvent.setup();
    const script: FakeScript = {
      saved: [folder('/w/a')],
      touch: () => new WorkspaceError('not_found'),
    };
    const { api, container, opened } = mount(script);
    await title();
    // the shell now says the folder is unusable
    api.saved = [folder('/w/a', { usable: false })];
    await user.click(screen.getByRole('button', { name: 'Open the folder a' }));
    expect(await title()).toHaveTextContent(EN['coding.gate.refused_title']!);
    expect(container.textContent).toContain(EN['coding.gate.refused_missing']!);
    expect(opened).toEqual([]);
    expect(api.calls.filter((c) => c === 'list').length).toBeGreaterThanOrEqual(2);
    expect(api.calls.some((c) => c.startsWith('check:'))).toBe(false);
    expect(screen.queryByRole('button', { name: 'Open the folder a' })).toBeNull();
  });

  it('a folder the shell marks as not usable has no Open key, says why, and can be removed', async () => {
    const user = userEvent.setup();
    const { api, container, opened } = mount({
      saved: [folder('/w/ok'), folder('/w/gone', { usable: false })],
    });
    await title();
    expect(screen.queryByRole('button', { name: 'Open the folder gone' })).toBeNull();
    const row = container.querySelector<HTMLElement>('.fd-ws__row[data-usable="false"]')!;
    expect(row.textContent).toContain(EN['coding.gate.recent_unusable']!);
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    await user.click(within(row).getByRole('button'));
    await waitFor(() => expect(api.calls).toContain('forget:/w/gone'));
    expect(opened).toEqual([]);
  });

  it('a list that cannot be read is an empty list, not an error screen', async () => {
    const { container } = mount({ listFails: true });
    expect(await title()).toHaveTextContent(EN['coding.gate.empty']!);
    expect(container.querySelector('.fd-ws__recent')).toBeNull();
  });
});

describe('names and paths are untrusted text', () => {
  const hostile = '/home/a/<img src=x onerror="window.__pwn=1">\u202E\u0007\u200Bevil';
  it('are drawn as text, with hidden characters turned into visible codes and a note', async () => {
    const { container } = mount({
      saved: [folder(hostile, { label: '<b>bold</b>\u202Egpj.txt' })],
    });
    await title();
    expect(container.querySelector('img, b, script')).toBeNull();
    expect((window as unknown as { __pwn?: number }).__pwn).toBeUndefined();
    const t = container.textContent!;
    expect(t).toContain('<img src=x onerror="window.__pwn=1">');
    expect(t).toContain('\\u{202E}');
    expect(t).toContain('\\u{7}');
    expect(t).toContain('\\u{200B}');
    expect(t).not.toMatch(/[\u202E\u0007\u200B]/);
    expect(t).toContain(EN['coding.gate.hidden_chars']!);
    // nothing became a link or a handler
    expect(container.querySelector('[href], [onerror], [onclick]')).toBeNull();
  });

  it('a long path is cut by wrapping, not by the text: all of it is in the page', async () => {
    const long = '/home/a/' + 'deep-folder-name/'.repeat(60) + 'end';
    const { container } = mount({
      saved: [folder(long.slice(0, 1000), { label: 'x'.repeat(120) })],
    });
    await title();
    expect(container.textContent).toContain(long.slice(0, 1000));
    expect(container.querySelector('.fd-ws__path')).not.toBeNull();
  });

  it('the name is shown apart from the path, and the path is a separate, directionless run', async () => {
    const { container } = mount({ saved: [folder('/w/proj')] });
    await title();
    const row = container.querySelector('.fd-ws__row')!;
    expect(row.querySelector('.fd-ws__name')?.textContent).toBe('proj');
    expect(row.querySelector('.fd-ws__path')?.getAttribute('dir')).toBe('ltr');
  });

  it('a label made only of hidden characters falls back to the path text', async () => {
    const { container } = mount({ saved: [folder('/w/p', { label: '\u200B' })] });
    await title();
    expect(container.querySelector('.fd-ws__name')?.textContent).toBe('\\u{200B}');
  });

  it('the text the button passes on is the stored path, never the cleaned one', async () => {
    const user = userEvent.setup();
    const path = '/w/a\u202Eb';
    const { api, opened } = mount({ saved: [folder(path)] });
    await title();
    await user.click(screen.getByRole('button', { name: /^Open the folder / }));
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(api.calls).toContain(`touch:${path}`);
    expect(opened[0]!.path).toBe(path);
  });
});

describe('the state is said in words', () => {
  it('every state has a cord word and a title', async () => {
    const seen = vi.fn();
    const { container } = mount();
    await title();
    seen(container.querySelector('.fd-cord__word')?.textContent);
    expect(seen).toHaveBeenCalledWith(EN['coding.gate.cord.empty']);
  });
  it('the checking state is on screen while Node.js is looked for', () => {
    const { container } = mount();
    expect(container.textContent).toContain(EN['coding.gate.checking_title']!);
    expect(container.querySelector('.fd-cord__word')?.textContent).toBe(
      EN['coding.gate.cord.checking'],
    );
  });
});

describe('the unsupported clean-up is stated on the entry', () => {
  it('says on the first screen that leftover programs are not cleaned up on Windows and macOS', async () => {
    mount();
    await title();
    expect(screen.getByText(EN['coding.gate.sweep_note']!)).toBeInTheDocument();
    expect(EN['coding.gate.sweep_note']).toMatch(/Windows and macOS/);
  });
});
