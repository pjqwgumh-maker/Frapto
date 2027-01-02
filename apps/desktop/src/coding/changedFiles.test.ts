// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { tool, turn } from '../features/coding/testkit.ledger';
import { changedFilesOf } from './changedFiles';

const edit = (path: string, over = {}) =>
  tool({
    tool: 'edit_file',
    approval: 'approved',
    phase: 'completed',
    isError: false,
    summary: { summary: '', paths: [path], previewIncomplete: false, clipped: false },
    ...over,
  });

describe('changedFilesOf: the files this conversation touched', () => {
  it('lists the files of writing tools with the state of the last word about them', () => {
    const r = changedFilesOf([
      turn({
        tools: [
          edit('a.txt'),
          edit('b.txt', { approval: 'rejected', phase: 'completed' }),
          edit('c.txt', { approval: 'pending', phase: 'proposed' }),
          edit('d.txt', { phase: 'unknown' }),
          edit('e.txt', { isError: true }),
          edit('f.txt', { approval: 'approved', phase: 'proposed' }),
        ],
      }),
    ]);
    expect(r.files.map((f) => [f.raw, f.state])).toEqual([
      ['a.txt', 'changed'],
      ['b.txt', 'kept'],
      ['c.txt', 'waiting'],
      ['d.txt', 'unknown'],
      ['e.txt', 'failed'],
      ['f.txt', 'running'],
    ]);
  });
  it('reading tools are not files that were touched', () => {
    const r = changedFilesOf([
      turn({
        tools: [
          tool({
            tool: 'read_file',
            summary: { summary: '', paths: ['x'], previewIncomplete: false, clipped: false },
          }),
        ],
      }),
    ]);
    expect(r.files).toEqual([]);
    expect(r.ranCommand).toBe(false);
  });
  it('a command that ran is said, because what it changed is not listed', () => {
    const r = changedFilesOf([
      turn({ tools: [tool({ tool: 'run_command', approval: 'approved', phase: 'completed' })] }),
    ]);
    expect(r.ranCommand).toBe(true);
    const n = changedFilesOf([
      turn({ tools: [tool({ tool: 'run_command', approval: 'rejected' })] }),
    ]);
    expect(n.ranCommand).toBe(false);
  });
  it('the same file twice is one row; the worse state wins; counts add up over changed actions', () => {
    const diff = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n-x\n+y\n+z';
    const mk = (over = {}) =>
      edit('a.txt', {
        summary: { summary: '', paths: ['a.txt'], diff, previewIncomplete: false, clipped: false },
        ...over,
      });
    const r = changedFilesOf([
      turn({ tools: [mk(), mk()] }),
      turn({ sendId: 't2', tools: [mk({ phase: 'unknown' })] }),
    ]);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ state: 'unknown', actions: 3, added: 4, removed: 2 });
  });
  it('at most 50 files, the rest counted', () => {
    const tools = Array.from({ length: 80 }, (_, i) => edit(`f${i}.txt`));
    const r = changedFilesOf([turn({ tools })]);
    expect(r.files).toHaveLength(50);
    expect(r.more).toBe(30);
  });
  it('paths are text: hidden characters are marks, and outside the folder is flagged', () => {
    const r = changedFilesOf(
      [turn({ tools: [edit('a\u202Eb.txt'), edit('../secret'), edit('/etc/hosts')] })],
      '/home/me/proj',
    );
    expect(r.files.map((f) => [f.path, f.place])).toEqual([
      ['a⟦U+202E⟧b.txt', 'unsafe'],
      ['../secret', 'traversal'],
      ['/etc/hosts', 'outside'],
    ]);
  });
  it('is total over odd input', () => {
    const odd = tool({ tool: 'edit_file', approval: 'approved' });
    (odd.summary as { paths: unknown }).paths = [5, null, { x: 1 }, 'ok'];
    expect(() =>
      changedFilesOf([turn({ tools: [odd] }), undefined as never, { tools: 3 } as never]),
    ).not.toThrow();
    expect(changedFilesOf([turn({ tools: [odd] })]).files.map((f) => f.raw)).toEqual(['ok']);
    expect(changedFilesOf(undefined as never).files).toEqual([]);
  });
});
