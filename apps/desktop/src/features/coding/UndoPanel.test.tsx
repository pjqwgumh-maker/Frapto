// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IMMEDIATE,
  __setAnnouncerForTest,
  createAnnouncer,
  currentAnnouncer,
} from '../../app/live/announcer';
import { HandClock } from '../../coding/approval/testkit';
import type { ChangedFiles } from '../../coding/changedFiles';
import type { UndoResult } from '../../coding/session';
import { undoModelOf, type UndoRequest } from '../../coding/undoModel';
import { i18n } from '../../i18n';
import { UNDO_ARM_MS, UndoPanel } from './UndoPanel';

const WS = '/home/me/work';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});
afterEach(cleanup);

const file = (path: string, over: Record<string, unknown> = {}) => ({
  raw: path,
  path,
  place: 'inside' as const,
  state: 'changed' as const,
  actions: 1,
  ...over,
});
const FILES: ChangedFiles = {
  files: [file('README.md'), file('src/a.ts')],
  more: 0,
  ranCommand: false,
};

const report = (over: Record<string, unknown> = {}) => ({
  status: 'report',
  turn: 1,
  restored: ['README.md', 'src/a.ts'],
  removed: [],
  conflicts: [],
  outside: [],
  needsConfirmation: [],
  shellRan: false,
  fullyUndone: true,
  truncated: false,
  ...over,
});
const answer = (over: Record<string, unknown> = {}): UndoResult => ({
  kind: 'report',
  model: undoModelOf(report(over), WS),
});

interface Deferred {
  promise: Promise<UndoResult>;
  resolve(r: UndoResult): void;
}
function deferred(): Deferred {
  let resolve!: (r: UndoResult) => void;
  const promise = new Promise<UndoResult>((r) => (resolve = r));
  return { promise, resolve };
}

function rig(over: Partial<Parameters<typeof UndoPanel>[0]> = {}, first?: UndoResult) {
  const clock = new HandClock();
  const sent: UndoRequest[] = [];
  const results: Array<UndoResult | Promise<UndoResult>> = first ? [first] : [];
  const run = vi.fn((req: UndoRequest) => {
    sent.push(req);
    return Promise.resolve(results.shift() ?? answer());
  });
  const props = {
    supported: true,
    running: false,
    expected: FILES,
    workspace: WS,
    run,
    clock,
    ...over,
  };
  const view = render(<UndoPanel {...props} />);
  return { clock, sent, run, results, view, props };
}

const arm = (c: HandClock) => act(() => c.advance(UNDO_ARM_MS));
const settle = () => act(async () => void (await Promise.resolve()));
const open = (name: RegExp | string = /Undo the changes/) => screen.getByRole('button', { name });
const user = () => userEvent.setup({ delay: null });

/** The whole undo as a person does it: press, wait the arming time, press the slip's Restore. */
async function doFirst(r: ReturnType<typeof rig>) {
  fireEvent.click(open(), { detail: 1 });
  arm(r.clock);
  fireEvent.click(screen.getByRole('button', { name: 'Restore these files' }), { detail: 1 });
  await settle();
  await settle();
}

describe('when Undo is offered', () => {
  it('is a button with no request sent yet', () => {
    const r = rig();
    expect(open()).not.toHaveAttribute('aria-disabled', 'true');
    expect(r.run).not.toHaveBeenCalled();
  });

  it.each([
    ['the server has no undo', { supported: false }, /not available in this conversation/],
    ['work is still running', { running: true }, /still running/],
    [
      'nothing was written',
      { expected: { files: [], more: 0, ranCommand: false } },
      /no changes to undo/,
    ],
  ] as const)(
    '%s: the button is disabled, the reason is in words, and a press sends nothing',
    (_n, over, reason) => {
      const r = rig(over as never);
      const b = open();
      expect(b).toHaveAttribute('aria-disabled', 'true');
      expect(document.body.textContent).toMatch(reason);
      expect(b.getAttribute('aria-describedby')).toBeTruthy();
      fireEvent.click(b, { detail: 1 });
      expect(screen.queryByRole('group')).toBeNull();
      expect(r.run).not.toHaveBeenCalled();
    },
  );

  it('says in plain words that files outside the work folder are never touched, and that a changed file is never written over', () => {
    rig();
    const text = document.body.textContent!;
    expect(text).toContain('Files outside the work folder are never touched by Undo.');
    expect(text).toContain('never writes over');
    expect(text).toContain('Changes made by a command cannot be undone');
  });
});

describe('the first confirmation (a slip)', () => {
  it('lists the files, has the focus on Cancel, and Enter or an early press never confirms', async () => {
    const r = rig();
    fireEvent.click(open(), { detail: 1 });
    const slip = document.querySelector<HTMLElement>('.fd-slip')!;
    expect(within(slip).getByText('README.md')).toBeTruthy();
    expect(within(slip).getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const restore = screen.getByRole('button', { name: 'Restore these files' });
    fireEvent.click(restore, { detail: 1 }); // not armed yet
    expect(r.run).not.toHaveBeenCalled();
    arm(r.clock);
    restore.focus();
    await user().keyboard('{Enter}{Enter}');
    expect(r.run).not.toHaveBeenCalled();
    await user().keyboard('{Enter>3/}');
    expect(r.run).not.toHaveBeenCalled();
  });

  it('a repeating Space does not confirm; a whole Space press does, once, with a request that names nothing', async () => {
    const r = rig();
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    const restore = screen.getByRole('button', { name: 'Restore these files' });
    restore.focus();
    fireEvent.keyDown(restore, { key: ' ', repeat: true });
    fireEvent.keyUp(restore, { key: ' ' });
    expect(r.run).not.toHaveBeenCalled();
    await user().keyboard(' ');
    await settle();
    expect(r.sent).toEqual([{}]);
  });

  it('Cancel sends nothing and the focus goes back to the Undo button', async () => {
    const r = rig();
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }), { detail: 1 });
    expect(r.run).not.toHaveBeenCalled();
    expect(screen.queryByRole('group')).toBeNull();
    expect(open()).toHaveFocus();
  });
});

describe('the answer', () => {
  it('fullyUndone: says restored, lists every file, and the fixed notes stay', async () => {
    const r = rig({}, answer({ shellRan: true }));
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.getAttribute('data-outcome')).toBe('undone');
    expect(res.textContent).toContain('Undone.');
    expect(res.textContent).toContain('README.md');
    expect(res.textContent).toContain('Changes made by a command cannot be undone.');
  });

  it('not fully undone is never called done: the words say only part, and why', async () => {
    const r = rig(
      {},
      answer({
        fullyUndone: false,
        conflicts: [{ path: 'src/a.ts', reason: 'modified_after' }],
        restored: ['README.md'],
      }),
    );
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.getAttribute('data-outcome')).toBe('partly_undone');
    expect(res.textContent).toContain('Only part of it was undone');
    expect(res.textContent).not.toMatch(/Undone\.|all restored/);
    expect(res.textContent).toContain('Not everything was undone.');
    expect(res.textContent).toContain('src/a.ts');
    expect(res.textContent).toContain('Changed after this action');
  });

  it('a changed file has NO button that would overwrite it, and nothing with force is ever sent', async () => {
    const r = rig(
      {},
      answer({ fullyUndone: false, conflicts: [{ path: 'src/a.ts', reason: 'modified_after' }] }),
    );
    await doFirst(r);
    const names = screen.queryAllByRole('button').map((b) => b.textContent);
    expect(names.join('|')).not.toMatch(/overwrite|force|上書き/i);
    expect(JSON.stringify(r.sent)).not.toMatch(/force|restoreOutsidePaths/);
  });

  it('nothing restored is its own headline', async () => {
    const r = rig({}, answer({ fullyUndone: false, restored: [], removed: [] }));
    await doFirst(r);
    expect(document.querySelector('.fd-undo__result')!.getAttribute('data-outcome')).toBe(
      'nothing_restored',
    );
    expect(document.body.textContent).toContain('No file was restored.');
  });

  it('the server saying there is nothing, or that a turn runs, or that undo is off, is said in words', async () => {
    for (const [status, text] of [
      ['nothing', 'There are no changes to undo.'],
      ['turn_in_progress', 'still running'],
      ['disabled', 'not available in this conversation'],
    ] as const) {
      const base = undoModelOf({ status }, WS);
      const r = rig(
        {},
        status === 'turn_in_progress'
          ? { kind: 'turn_running' }
          : ({ kind: 'report', model: base } as UndoResult),
      );
      await doFirst(r);
      expect(document.querySelector('.fd-undo__result')!.textContent).toContain(text);
      cleanup();
    }
  });

  it('a list over ten files folds: ten shown, a button for the rest', async () => {
    const many = Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`);
    const r = rig({}, answer({ restored: many, truncated: true }));
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.querySelectorAll('.fd-undo__restored li')).toHaveLength(10);
    expect(res.textContent).toContain('The list is shown only in part.');
    fireEvent.click(screen.getByRole('button', { name: /Show the other 290/ }));
    expect(res.querySelectorAll('.fd-undo__restored li')).toHaveLength(300);
  });

  it('a hostile path is text with its hidden characters shown, and nothing becomes an element', async () => {
    const bad = '<img src=x onerror=alert(1)>\u202Egpj.exe\u200B';
    const r = rig({}, answer({ restored: [bad] }));
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.querySelector('img')).toBeNull();
    expect(res.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(res.textContent).toContain('⟦U+202E⟧');
    expect(res.textContent).toContain('⟦U+200B⟧');
    expect(res.textContent).not.toContain('\u202E');
  });
});

describe('a path that needs a go-ahead', () => {
  const needs = (over: Record<string, unknown> = {}) =>
    answer({
      fullyUndone: false,
      restored: ['README.md'],
      needsConfirmation: [
        { path: '.env', flags: ['dotenv'] },
        { path: 'deploy/.git/config', flags: ['git_internal'] },
        { path: '/etc/hosts', flags: ['outside_workspace'] },
      ],
      ...over,
    });

  it('each path has its own button and its own words; there is no "all" control', async () => {
    const r = rig({}, needs());
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.textContent).toContain('settings file (.env)');
    expect(res.textContent).toContain('internal file of Git');
    const reviews = screen.getAllByRole('button', { name: /Review this file/ });
    expect(reviews).toHaveLength(2); // the third one is outside the folder
    expect(screen.queryByRole('button', { name: /all|every|すべて|全部/i })).toBeNull();
    expect(res.textContent).toContain('cannot be confirmed here');
    expect(res.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('a slip for that one path: Cancel has the focus, Enter confirms nothing, one press sends one path', async () => {
    const r = rig({}, needs());
    await doFirst(r);
    r.results.push(answer());
    fireEvent.click(screen.getAllByRole('button', { name: /Review this file/ })[0]!, {
      detail: 1,
    });
    const slip = document.querySelector<HTMLElement>('.fd-slip')!;
    expect(within(slip).getByText('.env')).toBeTruthy();
    expect(within(slip).queryByText('deploy/.git/config')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    const go = screen.getByRole('button', { name: 'Restore this file' });
    go.focus();
    arm(r.clock);
    await user().keyboard('{Enter}');
    expect(r.run).toHaveBeenCalledTimes(1);
    fireEvent.click(go, { detail: 1 });
    await settle();
    expect(r.sent).toEqual([{}, { confirmPaths: ['.env'] }]);
  });

  it('the slip for one path ignores a press before its waiting time is over', async () => {
    const r = rig({}, needs());
    await doFirst(r);
    r.results.push(answer());
    fireEvent.click(screen.getAllByRole('button', { name: /Review this file/ })[0]!, {
      detail: 1,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore this file' }), { detail: 1 });
    await settle();
    expect(r.run).toHaveBeenCalledTimes(1);
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Restore this file' }), { detail: 1 });
    await settle();
    expect(r.run).toHaveBeenCalledTimes(2);
  });

  it('only one slip is open at a time; opening another closes the first', async () => {
    const r = rig({}, needs());
    await doFirst(r);
    const b = screen.getAllByRole('button', { name: /Review this file/ });
    fireEvent.click(b[0]!, { detail: 1 });
    fireEvent.click(screen.getAllByRole('button', { name: /Review this file/ })[0]!, {
      detail: 1,
    });
    expect(document.querySelectorAll('.fd-slip')).toHaveLength(1);
  });

  it('Cancel on that slip sends nothing and the focus returns to its row', async () => {
    const r = rig({}, needs());
    await doFirst(r);
    const b = screen.getAllByRole('button', { name: /Review this file/ })[0]!;
    fireEvent.click(b, { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }), { detail: 1 });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('button', { name: /Review this file/ })[0]).toHaveFocus();
  });
});

describe('outside the work folder', () => {
  it('a file there is listed with its status and a copy note, and has no button at all', async () => {
    const r = rig(
      {},
      answer({
        fullyUndone: false,
        outside: [
          { path: '/home/me/.bashrc', status: 'left', copyKept: true },
          { path: '/home/me/x', status: 'unchanged', copyKept: false },
        ],
      }),
    );
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.textContent).toContain('/home/me/.bashrc');
    expect(res.textContent).toContain('A file outside the folder was left as it is.');
    expect(res.textContent).toContain('A copy of it is kept.');
    expect(within(res).queryAllByRole('button', { name: /restore|review/i })).toHaveLength(0);
    expect(r.sent).toEqual([{}]);
  });
});

describe('failures', () => {
  it('no answer in 60 s is "unknown outcome", not done, not failed, and is never repeated by itself', async () => {
    const r = rig({}, { kind: 'unknown' });
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.getAttribute('data-outcome')).toBe('unknown');
    expect(res.textContent).toContain('Unknown outcome');
    expect(res.textContent).toContain('Check the files yourself');
    expect(res.textContent).not.toMatch(/Undone\.|failed|Failed/);
    act(() => r.clock.advance(600_000));
    await settle();
    expect(r.run).toHaveBeenCalledTimes(1);
  });

  it("Ask again is the person's: it sends nothing, it goes back to the button and the slip", async () => {
    const r = rig({}, { kind: 'unknown' });
    await doFirst(r);
    fireEvent.click(screen.getByRole('button', { name: 'Ask again' }), { detail: 1 });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(open()).toBeTruthy();
    expect(document.querySelector('.fd-undo__result')).toBeNull();
  });

  it('a refusal says so; it is not "done" and not "unknown"', async () => {
    const r = rig({}, { kind: 'refused' });
    await doFirst(r);
    const res = document.querySelector<HTMLElement>('.fd-undo__result')!;
    expect(res.getAttribute('data-outcome')).toBe('refused');
    expect(res.textContent).toContain('refused');
  });

  it('no_session (the conversation changed) shows nothing at all', async () => {
    const r = rig({}, { kind: 'no_session' });
    await doFirst(r);
    expect(document.querySelector('.fd-undo__result')).toBeNull();
    expect(open()).toBeTruthy();
  });
});

describe('while a request is in flight', () => {
  it('everything is locked; a second press sends nothing; the answer then unlocks it', async () => {
    const d = deferred();
    const r = rig();
    r.results.push(d.promise);
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Restore these files' }), { detail: 1 });
    await settle();
    expect(document.body.textContent).toContain('Restoring');
    expect(open()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(open(), { detail: 1 });
    expect(document.querySelector('.fd-slip')).toBeNull();
    expect(r.run).toHaveBeenCalledTimes(1);
    await act(async () => d.resolve(answer()));
    await settle();
    expect(document.querySelector('.fd-undo__result')).not.toBeNull();
  });

  it('an answer that arrives after the conversation was left is never shown in the new one', async () => {
    const d = deferred();
    const r = rig();
    r.results.push(d.promise);
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Restore these files' }), { detail: 1 });
    await settle();
    // another conversation: the screen gives the panel another key
    const key = <UndoPanel key="other" {...r.props} />;
    r.view.rerender(key);
    await act(async () => d.resolve(answer()));
    await settle();
    expect(document.querySelector('.fd-undo__result')).toBeNull();
    expect(open()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('an answer that arrives after the folder changed in the same panel is never shown', async () => {
    const d = deferred();
    const r = rig();
    r.results.push(d.promise);
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Restore these files' }), { detail: 1 });
    await settle();
    r.view.rerender(<UndoPanel {...r.props} workspace="/home/me/other" />);
    await act(async () => d.resolve(answer()));
    await settle();
    expect(document.querySelector('.fd-undo__result')).toBeNull();
    expect(currentAnnouncer().spoken()).not.toContain('put back');
  });

  it('two presses inside one moment send one request', async () => {
    const d = deferred();
    const r = rig();
    r.results.push(d.promise);
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    const b = screen.getByRole('button', { name: 'Restore these files' });
    act(() => {
      fireEvent.click(b, { detail: 1 });
      fireEvent.click(b, { detail: 1 });
    });
    expect(r.run).toHaveBeenCalledTimes(1);
    await act(async () => d.resolve(answer()));
  });

  it('a request that throws is an unknown outcome, never a refusal or a success', async () => {
    const r = rig({
      run: vi.fn(() => Promise.reject(new Error('boom'))),
    });
    await doFirst(r);
    expect(document.querySelector('.fd-undo__result')?.getAttribute('data-outcome')).toBe(
      'unknown',
    );
    expect(document.body.textContent).toContain('Unknown outcome');
  });

  it('an answer after the panel is gone changes nothing and raises nothing', async () => {
    const d = deferred();
    const r = rig();
    r.results.push(d.promise);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fireEvent.click(open(), { detail: 1 });
    arm(r.clock);
    fireEvent.click(screen.getByRole('button', { name: 'Restore these files' }), { detail: 1 });
    await settle();
    r.view.unmount();
    await act(async () => d.resolve(answer()));
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
    expect(currentAnnouncer().spoken()).not.toContain('restored');
  });
});

describe('what is said aloud', () => {
  it('only fixed sentences, one per state, never a path', async () => {
    const r = rig({}, answer({ restored: ['secret-name-xyz.txt'], fullyUndone: false }));
    await doFirst(r);
    currentAnnouncer().flush();
    const said = currentAnnouncer().spoken();
    expect(said).toContain('Only some files were put back.');
    expect(said).not.toContain('secret-name-xyz');
  });

  it('an unknown outcome is announced as unknown, never as done', async () => {
    const r = rig({}, { kind: 'unknown' });
    await doFirst(r);
    currentAnnouncer().flush();
    expect(currentAnnouncer().spoken()).toContain('Result unknown');
    expect(currentAnnouncer().spoken()).not.toMatch(/put back\./);
  });
});
