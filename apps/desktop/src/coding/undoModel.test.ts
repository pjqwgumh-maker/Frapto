// SPDX-License-Identifier: Apache-2.0
// The undo report as the screen's model (undoModel.ts): honest about a partial undo, a shell that ran, a cut list;
// and requests that can only name what the report itself listed, one path at a time.
import { AppServerClientError } from '@frapto/app-server-client';
import { MAX_UNDO_PATH_CHARS, MAX_UNDO_PATHS } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import {
  confirmRequest,
  forceRequest,
  outsideRequest,
  undoFailureOf,
  undoModelOf,
  undoNotes,
} from './undoModel';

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
      expect(m.headline === 'unreadable' || m.headline === 'partly_undone').toBe(true);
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
    expect(m.needsConfirmation[0]).toEqual({ path: '.env', flags: ['secret'] });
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

describe('the requests', () => {
  const m = undoModelOf(
    report({
      fullyUndone: false,
      needsConfirmation: [
        { path: '.env', flags: ['secret'] },
        { path: '.git/config', flags: ['git'] },
      ],
      outside: [
        { path: '/etc/app.conf', status: 'left', copyKept: false },
        { path: '/etc/done.conf', status: 'restored', copyKept: false },
      ],
      conflicts: [
        { path: 'a.ts', reason: 'modified_after' },
        { path: 'b.ts', reason: 'modified_after' },
        { path: 'c.ts', reason: 'missing' },
      ],
    }),
  );

  it('a confirmation names exactly one path, and only one the report listed', () => {
    expect(confirmRequest(m, '.env')).toEqual({ confirmPaths: ['.env'] });
    expect(confirmRequest(m, '.git/config')).toEqual({ confirmPaths: ['.git/config'] });
    expect(confirmRequest(m, 'src/other.ts')).toBeNull();
    expect(confirmRequest(m, '')).toBeNull();
  });

  it('an outside file can be restored only if the report left it alone', () => {
    expect(outsideRequest(m, '/etc/app.conf')).toEqual({ restoreOutsidePaths: ['/etc/app.conf'] });
    expect(outsideRequest(m, '/etc/done.conf')).toBeNull();
    expect(outsideRequest(m, '/etc/passwd')).toBeNull();
  });

  it('force is offered for a file changed after, and names every file the one switch would overwrite', () => {
    expect(forceRequest(m, 'a.ts')).toEqual({
      request: { force: true },
      overwrites: ['a.ts', 'b.ts'],
    });
    expect(forceRequest(m, 'c.ts')).toBeNull();
    expect(forceRequest(m, 'nothing.ts')).toBeNull();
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
