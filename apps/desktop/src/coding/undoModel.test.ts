// SPDX-License-Identifier: Apache-2.0
// The undo report as the screen's model (undoModel.ts): honest about a partial undo, a shell that ran, a cut list;
// and requests that can only name what the report itself listed, one path at a time.
import { AppServerClientError } from '@frapto/app-server-client';
import { MAX_UNDO_PATH_CHARS, MAX_UNDO_PATHS } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import * as model from './undoModel';
import {
  confirmRequest,
  firstRequest,
  safeUndoRequest,
  undoFailureOf,
  undoModelOf,
  undoNotes,
} from './undoModel';

const WS = '/home/me/work';

const report = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: 'report',
  turn: 2,
  restored: ['a.ts'],
  removed: ['b.ts'],
  conflicts: [],
  outside: [],
  needsConfirmation: [],
  shellRan: false,
  fullyUndone: true,
  truncated: false,
  ...over,
});

describe('the headline', () => {
  it('says undone only when the server said fullyUndone', () => {
    expect(undoModelOf(report()).headline).toBe('undone');
    const partial = undoModelOf(
      report({ fullyUndone: false, conflicts: [{ path: 'c.ts', reason: 'modified_after' }] }),
    );
    expect(partial.headline).toBe('partly_undone');
    expect(partial.fullyUndone).toBe(false);
    expect(undoNotes(partial)).toContain('partial');
  });

  it.each([
    ['nothing', 'nothing_to_undo'],
    ['turn_in_progress', 'turn_running'],
    ['disabled', 'disabled'],
  ] as const)('status %s is %s', (status, headline) => {
    expect(undoModelOf({ status }).headline).toBe(headline);
  });

  it('anything that is not a report of the protocol is unreadable, never done', () => {
    for (const v of [
      null,
      undefined,
      3,
      'ok',
      [],
      {},
      { status: 'done' },
      { status: 'report', fullyUndone: 'yes' },
    ]) {
      const m = undoModelOf(v);
      expect(['unreadable', 'nothing_restored', 'partly_undone']).toContain(m.headline);
      expect(m.fullyUndone).toBe(false);
    }
  });

  it('a shell that ran and a cut list are always in the notes, even when everything else was undone', () => {
    const m = undoModelOf(report({ shellRan: true, truncated: true }));
    expect(m.headline).toBe('undone');
    expect(undoNotes(m)).toEqual(['shell_ran', 'truncated']);
    expect(undoNotes(undoModelOf(report()))).toEqual([]);
  });
});

describe('the lists', () => {
  it('keep the six conflict reasons and the outside states, and drop what is not one of them', () => {
    const m = undoModelOf(
      report({
        conflicts: [
          { path: 'a', reason: 'modified_after' },
          { path: 'b', reason: 'missing' },
          { path: 'c', reason: 'unsafe_path' },
          { path: 'd', reason: 'needs_confirmation' },
          { path: 'e', reason: 'backup_unusable' },
          { path: 'f', reason: 'io_error' },
          { path: 'g', reason: '<b>new reason</b>' },
        ],
        outside: [
          { path: '/x', status: 'left', copyKept: true },
          { path: '/y', status: 'exploded', copyKept: false },
        ],
      }),
    );
    expect(m.conflicts.map((c) => c.reason)).toEqual([
      'modified_after',
      'missing',
      'unsafe_path',
      'needs_confirmation',
      'backup_unusable',
      'io_error',
    ]);
    expect(m.outside).toEqual([{ path: '/x', status: 'left', copyKept: true }]);
  });

  it('cap the number of paths and the length of each; flags are words or nothing', () => {
    const many = Array.from({ length: MAX_UNDO_PATHS + 40 }, () =>
      'q'.repeat(MAX_UNDO_PATH_CHARS + 20),
    );
    const m = undoModelOf(
      report({
        restored: many,
        needsConfirmation: [{ path: '.env', flags: ['secret', '<x>', 'a'.repeat(99), 7] }],
      }),
    );
    expect(m.restored).toHaveLength(MAX_UNDO_PATHS);
    expect(m.restored[0]!.length).toBe(MAX_UNDO_PATH_CHARS);
    expect(m.needsConfirmation[0]).toEqual({ path: '.env', flags: ['secret'], confirmable: true });
  });
});

describe('the cut of a path', () => {
  it('never falls between the two halves of a surrogate pair', () => {
    const p = 'a'.repeat(MAX_UNDO_PATH_CHARS - 1) + '\u{1F600}tail';
    const m = undoModelOf(report({ restored: [p], needsConfirmation: [{ path: p, flags: [] }] }));
    expect(m.restored[0]).toBe('a'.repeat(MAX_UNDO_PATH_CHARS - 1));
    expect(m.needsConfirmation[0]!.path).toBe('a'.repeat(MAX_UNDO_PATH_CHARS - 1));
  });
});

describe('safeUndoRequest', () => {
  it('a path longer than the protocol allows is refused, a path of exactly the limit is not', () => {
    const at = `${'a'.repeat(396)}.txt`;
    expect(at).toHaveLength(400);
    expect(safeUndoRequest({ confirmPaths: [at] }, WS)).toEqual({ confirmPaths: [at] });
    expect(safeUndoRequest({ confirmPaths: [`${at}x`] }, WS)).toBeNull();
  });
});

describe('the requests', () => {
  const m = undoModelOf(
    report({
      fullyUndone: false,
      restored: [],
      removed: [],
      needsConfirmation: [
        { path: '.env', flags: ['dotenv'] },
        { path: 'sub/.git/config', flags: ['git_internal'] },
        { path: '/etc/app.conf', flags: ['outside_workspace'] },
        { path: `${WS}/abs.txt`, flags: [] },
        { path: '../up.txt', flags: [] },
        { path: 'bidi\u202Eexe.txt', flags: [] },
      ],
      outside: [
        { path: '/etc/app.conf', status: 'left', copyKept: false },
        { path: '/etc/done.conf', status: 'restored', copyKept: false },
      ],
      conflicts: [
        { path: 'a.ts', reason: 'modified_after' },
        { path: 'b.ts', reason: 'modified_after' },
      ],
    }),
    WS,
  );

  it('the first request names nothing: no path, no force, no outside file', () => {
    expect(firstRequest()).toEqual({});
  });

  it('a confirmation names exactly one path, and only one the report listed', () => {
    expect(confirmRequest(m, '.env')).toEqual({ confirmPaths: ['.env'] });
    expect(confirmRequest(m, 'sub/.git/config')).toEqual({ confirmPaths: ['sub/.git/config'] });
    expect(confirmRequest(m, `${WS}/abs.txt`)).toEqual({ confirmPaths: [`${WS}/abs.txt`] });
    expect(confirmRequest(m, 'src/other.ts')).toBeNull();
    expect(confirmRequest(m, 'a.ts')).toBeNull(); // a conflict is not a path that asks for a go-ahead
    expect(confirmRequest(m, '')).toBeNull();
  });

  it('a path outside the folder, climbing out, or with a hidden character can never be confirmed (the host refuses them)', () => {
    expect(confirmRequest(m, '/etc/app.conf')).toBeNull();
    expect(confirmRequest(m, '../up.txt')).toBeNull();
    expect(confirmRequest(m, 'bidi\u202Eexe.txt')).toBeNull();
    const byPath = new Map(m.needsConfirmation.map((n) => [n.path, n.confirmable]));
    expect(byPath.get('.env')).toBe(true);
    expect(byPath.get('/etc/app.conf')).toBe(false);
    // without a known folder an absolute path cannot be checked: not confirmable
    const noWs = undoModelOf(report({ needsConfirmation: [{ path: `${WS}/abs.txt`, flags: [] }] }));
    expect(confirmRequest(noWs, `${WS}/abs.txt`)).toBeNull();
  });

  it('there is no request that forces an overwrite or restores a file outside the folder: the model cannot produce one', () => {
    expect('forceRequest' in model).toBe(false);
    expect('outsideRequest' in model).toBe(false);
    const paths = [
      ...m.needsConfirmation.map((n) => n.path),
      ...m.conflicts.map((c) => c.path),
      ...m.outside.map((o) => o.path),
      '',
      'zzz',
    ];
    for (const p of paths) {
      const r = confirmRequest(m, p);
      if (r === null) continue;
      expect(Object.keys(r)).toEqual(['confirmPaths']);
      expect(r.confirmPaths).toEqual([p]);
      expect(JSON.stringify(r)).not.toMatch(/force|restoreOutsidePaths/);
    }
    expect(JSON.stringify(firstRequest())).toBe('{}');
  });
});

describe('the headline when nothing came back', () => {
  it('a report that restored and removed nothing and is not full is "nothing restored", never undone or partly', () => {
    const m = undoModelOf(
      report({
        fullyUndone: false,
        restored: [],
        removed: [],
        conflicts: [{ path: 'a', reason: 'modified_after' }],
      }),
    );
    expect(m.headline).toBe('nothing_restored');
    expect(undoNotes(m)).toContain('partial');
  });
  it('with something restored and not full it is partly undone', () => {
    expect(undoModelOf(report({ fullyUndone: false })).headline).toBe('partly_undone');
  });
});

describe('a failed undo', () => {
  it('the server saying no is known; a timeout or a closed connection is unknown', () => {
    expect(undoFailureOf(new AppServerClientError('rpc', { rpcCode: -32000 }))).toBe('refused');
    expect(undoFailureOf(new AppServerClientError('timeout'))).toBe('unknown');
    expect(undoFailureOf(new AppServerClientError('closed'))).toBe('unknown');
    expect(undoFailureOf(new AppServerClientError('invalid_response'))).toBe('unknown');
    expect(undoFailureOf(new Error('who knows'))).toBe('unknown');
    expect(undoFailureOf(new AppServerClientError('invalid_argument'))).toBe('refused');
  });
});
