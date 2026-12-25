// SPDX-License-Identifier: Apache-2.0
//
// The journal when the disk misbehaves: no space, no permission, an fsync or a rename that fails. The real file
// system cannot be made to do that on demand (and as root nothing is ever "permission denied"), so `node:fs` is
// wrapped: every call goes to the real function unless a test has armed a fault for it. Everything else (the
// workspace, the tools, the files) is real.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FsName = 'writeSync' | 'fsyncSync' | 'openSync' | 'renameSync';
interface Fault {
  code: string;
  /** Only when the first argument (a path) matches. */
  when?: RegExp;
  /** How many matching calls to let through first. */
  skip?: number;
}
const faults = vi.hoisted(() => ({ armed: new Map<string, unknown>() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrap =
    <A extends unknown[], R>(name: FsName, fn: (...a: A) => R) =>
    (...args: A): R => {
      const f = faults.armed.get(name) as Fault | undefined;
      if (f !== undefined) {
        const subject = typeof args[0] === 'string' ? args[0] : '';
        if (f.when === undefined || f.when.test(subject)) {
          if ((f.skip ?? 0) > 0) f.skip = (f.skip ?? 0) - 1;
          else throw Object.assign(new Error(`injected ${f.code}`), { code: f.code });
        }
      }
      return fn(...args);
    };
  return {
    ...actual,
    writeSync: wrap('writeSync', actual.writeSync as (...a: unknown[]) => number),
    fsyncSync: wrap('fsyncSync', actual.fsyncSync as (...a: unknown[]) => void),
    openSync: wrap('openSync', actual.openSync as (...a: unknown[]) => number),
    renameSync: wrap('renameSync', actual.renameSync as (...a: unknown[]) => void),
  };
});

const { Journal, JournalError } = await import('./checkpoint.js');
const { projectHash } = await import('./session/projectHash.js');
const { makeBox, makeCtx, openWorkspace } = await import('./tools/testbox.js');
const { writeFileTool } = await import('./tools/writeFile.js');
type Box = ReturnType<typeof makeBox>;

const SID = 's_aaaaaaaaaaaaaaaa';
let box: Box;
let data: string;
beforeEach(() => {
  box = makeBox();
  data = join(box.base, 'data');
});
afterEach(() => {
  faults.armed.clear();
  box.cleanup();
});

const arm = (name: FsName, f: Fault): void => void faults.armed.set(name, f);
const disarm = (): void => faults.armed.clear();
const p = (rel: string): string => join(box.proj, rel);
const turnDir = (turn: number): string =>
  join(data, 'checkpoints', projectHash(box.proj), SID, String(turn));
const leftovers = (turn: number): string[] =>
  readdirSync(turnDir(turn)).filter((n) => n.endsWith('.tmp') || n.endsWith('.bak'));

async function open() {
  const workspace = await openWorkspace(box);
  return Journal.open({ dataDir: data, root: box.proj, sessionId: SID, workspace });
}

describe('Journal: a disk that fails stops the write (fail closed)', () => {
  for (const [name, f] of [
    ['no space while copying the file', { name: 'writeSync', code: 'ENOSPC', when: undefined }],
    ['no permission to create the copy', { name: 'openSync', code: 'EACCES', when: /\.bak$/ }],
    ['fsync of the copy fails', { name: 'fsyncSync', code: 'EIO', when: undefined }],
    [
      'no permission to create the manifest',
      { name: 'openSync', code: 'EACCES', when: /manifest\..*\.tmp$/ },
    ],
    [
      'the rename of the manifest fails',
      { name: 'renameSync', code: 'EIO', when: /manifest\..*\.tmp$/ },
    ],
  ] as const) {
    it(`${name}: beforeWrite refuses, nothing is left behind, the next try works`, async () => {
      writeFileSync(p('a.txt'), 'keep\n');
      const j = await open();
      j.beginTurn(1);
      arm(f.name as FsName, { code: f.code, ...(f.when !== undefined ? { when: f.when } : {}) });
      const e = await j.beforeWrite(p('a.txt')).then(
        () => undefined,
        (x: unknown) => x as Error,
      );
      expect(e).toBeInstanceOf(JournalError);
      expect((e as InstanceType<typeof JournalError>).code).toBe('io');
      expect(e?.message).toContain(f.code); // an errno code, nothing else
      expect(e?.message).not.toContain(data);
      expect(e?.message).not.toContain('keep');
      expect(readFileSync(p('a.txt'), 'utf8')).toBe('keep\n');
      if (existsSync(turnDir(1))) expect(leftovers(1)).toEqual([]);
      disarm();
      await j.beforeWrite(p('a.txt')); // the disk is back: the journal recovers
      writeFileSync(p('a.txt'), 'new\n');
      await j.afterWrite(p('a.txt'));
      j.endTurn(1);
      const r = await j.undoLastTurn();
      expect(r).toMatchObject({ status: 'report', restored: ['a.txt'], complete: true });
      expect(readFileSync(p('a.txt'), 'utf8')).toBe('keep\n');
    });
  }

  it('the real write tool does not write when the journal cannot save its copy', async () => {
    writeFileSync(p('a.txt'), 'keep\n');
    const j = await open();
    j.beginTurn(1);
    const ctx = { ...(await makeCtx(box)), checkpoint: j };
    const args = { path: 'a.txt', content: 'new\n' };
    const d = await writeFileTool.describe(args, ctx);
    arm('writeSync', { code: 'ENOSPC' });
    const out = await writeFileTool.run(args, { ...ctx, fingerprint: d.fingerprint! });
    disarm();
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/checkpoint refused/);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('keep\n');
  });

  it('a failing afterWrite is reported to the tool (the file was written, undo may not be possible)', async () => {
    writeFileSync(p('a.txt'), 'keep\n');
    const j = await open();
    j.beginTurn(1);
    const ctx = { ...(await makeCtx(box)), checkpoint: j };
    const args = { path: 'a.txt', content: 'new\n' };
    const d = await writeFileTool.describe(args, ctx);
    // let the copy and its manifest through, fail the manifest write of afterWrite
    arm('openSync', { code: 'ENOSPC', when: /manifest\..*\.tmp$/, skip: 1 });
    const out = await writeFileTool.run(args, { ...ctx, fingerprint: d.fingerprint! });
    disarm();
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/WAS written, but the checkpoint could not record it/);
    // the journal still knows the write was announced: undo does not clobber a file it cannot vouch for
    j.endTurn(1);
    const r = await j.undoLastTurn();
    expect(r).toMatchObject({
      status: 'report',
      conflicts: [{ path: 'a.txt', reason: 'modified_after' }],
    });
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('new\n');
  });

  it('a shell note that cannot be saved throws, so the command does not run', async () => {
    const j = await open();
    j.beginTurn(1);
    arm('openSync', { code: 'EACCES', when: /manifest\..*\.tmp$/ });
    expect(() => j.noteShell()).toThrow(JournalError);
    disarm();
    j.noteShell();
    j.endTurn(1);
    expect(await j.undoLastTurn()).toMatchObject({ status: 'report', shellRan: true });
  });
});

describe('Journal: beginTurn proves the journal can be written', () => {
  it('a journal directory that cannot be written to makes beginTurn throw (the loop then reports hook_failed)', async () => {
    const j = await open();
    j.beginTurn(1);
    j.endTurn(1);
    arm('openSync', { code: 'EACCES', when: /\.probe-/ });
    expect(() => j.beginTurn(2)).toThrow(JournalError);
    expect(j.activeTurn).toBeUndefined();
    disarm();
    j.beginTurn(2);
    expect(j.activeTurn).toBe(2);
    expect(
      readdirSync(join(data, 'checkpoints', projectHash(box.proj), SID)).filter((n) =>
        n.includes('probe'),
      ),
    ).toEqual([]);
  });
});

describe('Journal: a manifest that cannot be READ is not a damaged manifest', () => {
  it('an I/O error (EACCES, EIO) is reported and the turn stays where it is; only content that is not valid is set aside', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    await j.beforeWrite(p('a.txt'));
    writeFileSync(p('a.txt'), 'a1\n');
    await j.afterWrite(p('a.txt'));
    j.endTurn(1);
    arm('openSync', { code: 'EACCES', when: /manifest\.json$/ });
    const e = await j.undoLastTurn().then(
      () => undefined,
      (x: unknown) => x as InstanceType<typeof JournalError>,
    );
    expect(e).toBeInstanceOf(JournalError);
    expect(e?.code).toBe('io');
    disarm();
    expect(existsSync(join(turnDir(1), 'manifest.json'))).toBe(true); // not renamed away
    expect(j.warnings).toEqual([]);
    const fresh = await open(); // a new process reads it fine
    expect(await fresh.undoLastTurn()).toMatchObject({ status: 'report', restored: ['a.txt'] });
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a0\n');
  });
});
