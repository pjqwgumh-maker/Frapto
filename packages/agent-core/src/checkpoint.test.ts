// SPDX-License-Identifier: Apache-2.0
//
// The file journal behind /undo. Real files in a real temporary tree, a real Workspace, the real write tools
// and, for the wiring, the real loop. Nothing here is mocked: a tampered journal is a real tampered file.

import type { ChatBackend, ChatEvent, ToolCall } from '@frapto/relay-client';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Journal,
  JournalError,
  NOOP_CHECKPOINT,
  type JournalOptions,
  type UndoReport,
} from './checkpoint.js';
import { DEFAULT_LIMITS } from './limits.js';
import { runTurn } from './loop.js';
import { createRedactor } from './redact.js';
import { projectHash } from './session/projectHash.js';
import { ToolRegistry } from './tools/registry.js';
import { editFileTool } from './tools/editFile.js';
import { makeBox, makeCtx, openWorkspace, type Box } from './tools/testbox.js';
import { writeFileTool } from './tools/writeFile.js';
import type {
  AgentDeps,
  AgentState,
  CheckpointHook,
  Tool,
  ToolContext,
  ToolOutput,
} from './types.js';

const SID = 's_aaaaaaaaaaaaaaaa';
const SID2 = 's_bbbbbbbbbbbbbbbb';

let box: Box;
let data: string;
beforeEach(() => {
  box = makeBox();
  data = join(box.base, 'data');
});
afterEach(() => box.cleanup());

const p = (rel: string): string => join(box.proj, rel);
const sessionDir = (sid = SID): string => join(data, 'checkpoints', projectHash(box.proj), sid);
const turnDir = (turn: number, sid = SID): string => join(sessionDir(sid), String(turn));
const manifestFile = (turn: number, sid = SID): string => join(turnDir(turn, sid), 'manifest.json');
const readManifest = (turn: number): Record<string, unknown> =>
  JSON.parse(readFileSync(manifestFile(turn), 'utf8')) as Record<string, unknown>;
const writeManifest = (turn: number, m: unknown): void =>
  writeFileSync(manifestFile(turn), JSON.stringify(m));
const mode = (path: string): number => statSync(path).mode & 0o777;

async function open(extra: Partial<JournalOptions> = {}, sessionId = SID): Promise<Journal> {
  const workspace = await openWorkspace(box);
  return Journal.open({ dataDir: data, root: box.proj, sessionId, workspace, ...extra });
}

/** What a write tool does around its write: beforeWrite, the write itself, afterWrite. */
async function agentWrite(
  j: CheckpointHook,
  rel: string,
  content: string | Buffer,
  m?: number,
): Promise<void> {
  const abs = p(rel);
  await j.beforeWrite(abs);
  writeFileSync(abs, content);
  if (m !== undefined) chmodSync(abs, m);
  await j.afterWrite(abs);
}

async function undo(j: Journal, o?: Parameters<Journal['undoLastTurn']>[0]): Promise<UndoReport> {
  const r = await j.undoLastTurn(o);
  if (r === undefined) throw new Error('nothing to undo');
  return r;
}

describe('Journal: the plan cases', () => {
  it('edit then undo restores the exact bytes and mode', async () => {
    const original = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x0d, 0x0a, 0xc3, 0x28, 0x80]);
    writeFileSync(p('a.bin'), original);
    chmodSync(p('a.bin'), 0o750);
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.bin', 'replaced\n');
    chmodSync(p('a.bin'), 0o600); // the mode changed too: undo brings the old one back
    const r = await undo(j);
    expect(r).toMatchObject({ turn: 1, restored: ['a.bin'], removed: [], conflicts: [] });
    expect(r.complete).toBe(true);
    expect(readFileSync(p('a.bin')).equals(original)).toBe(true);
    expect(mode(p('a.bin'))).toBe(0o750);
  });

  it('a file created in the turn is removed and its created directories too, but a directory that gained other files stays', async () => {
    const j = await open();
    j.beginTurn(1);
    mkdirSync(p('made'));
    j.noteDirCreated(p('made'));
    mkdirSync(p('made/deep'));
    j.noteDirCreated(p('made/deep'));
    await agentWrite(j, 'made/deep/f.txt', 'x');
    mkdirSync(p('lone'));
    j.noteDirCreated(p('lone'));
    await agentWrite(j, 'lone/g.txt', 'y');
    writeFileSync(p('made/mine.txt'), 'the user added this'); // `made` gained a file of its own
    const r = await undo(j);
    expect(r.removed.sort()).toEqual(['lone/g.txt', 'made/deep/f.txt']);
    expect(r.conflicts).toEqual([]);
    expect(r.complete).toBe(true);
    expect(existsSync(p('lone'))).toBe(false);
    expect(existsSync(p('made/deep'))).toBe(false);
    expect(readFileSync(p('made/mine.txt'), 'utf8')).toBe('the user added this');
  });

  it('two edits of one file in the same turn restore the state before the turn', async () => {
    writeFileSync(p('a.txt'), 'v0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'v1\n');
    await agentWrite(j, 'a.txt', 'v2\n');
    const r = await undo(j);
    expect(r.restored).toEqual(['a.txt']);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('v0\n');
  });

  it('undo twice undoes two turns in order', async () => {
    writeFileSync(p('a.txt'), 'v0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'v1\n');
    j.beginTurn(2);
    await agentWrite(j, 'a.txt', 'v2\n');
    await agentWrite(j, 'b.txt', 'new\n');
    const first = await undo(j);
    expect(first.turn).toBe(2);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('v1\n');
    expect(existsSync(p('b.txt'))).toBe(false);
    const second = await undo(j);
    expect(second.turn).toBe(1);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('v0\n');
    expect(await j.undoLastTurn()).toBeUndefined();
  });

  it('a file changed after the agent wrote it (modified_after) is skipped and reported; force restores it', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    writeFileSync(p('b.txt'), 'b0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    await agentWrite(j, 'b.txt', 'b1\n');
    writeFileSync(p('a.txt'), 'a1\nmy own edit\n'); // the user saved
    const r = await undo(j);
    expect(r.conflicts).toEqual([{ path: 'a.txt', reason: 'modified_after' }]);
    expect(r.restored).toEqual(['b.txt']);
    expect(r.complete).toBe(false);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a1\nmy own edit\n'); // never clobbered silently
    expect(readFileSync(p('b.txt'), 'utf8')).toBe('b0\n');
    // asking again does not touch the user's file either, and does not redo what was done
    const again = await undo(j);
    expect(again.turn).toBe(1);
    expect(again.conflicts).toEqual([{ path: 'a.txt', reason: 'modified_after' }]);
    expect(again.restored).toEqual([]);
    expect(again.unchanged).toEqual(['b.txt']);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a1\nmy own edit\n');
    const forced = await undo(j, { force: true });
    expect(forced.restored).toEqual(['a.txt']);
    expect(forced.complete).toBe(true);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a0\n');
    expect(await j.undoLastTurn()).toBeUndefined();
  });

  it('a file the user deleted after the agent wrote it is reported as missing and not recreated, unless forced', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    rmSync(p('a.txt'));
    const r = await undo(j);
    expect(r.conflicts).toEqual([{ path: 'a.txt', reason: 'missing' }]);
    expect(existsSync(p('a.txt'))).toBe(false);
    const f = await undo(j, { force: true });
    expect(f.restored).toEqual(['a.txt']);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a0\n');
  });

  it('a tampered manifest with ../ or an absolute path is refused and nothing outside the root is touched', async () => {
    const victim = join(box.outside, 'victim.txt');
    writeFileSync(victim, 'precious\n');
    const outDir = join(box.outside, 'emptydir');
    mkdirSync(outDir);
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    const m = readManifest(1) as {
      files: Record<string, unknown>[];
      createdDirs: string[];
    };
    const real = m.files[0]!;
    // four forged entries next to the real one; the first two even have a hash that matches the victim
    const sha = (await import('node:crypto'))
      .createHash('sha256')
      .update('precious\n')
      .digest('hex');
    const forged = (rel: string): Record<string, unknown> => ({
      rel,
      existed: false,
      mode: null,
      sha256Before: null,
      sha256After: sha,
    });
    m.files = [
      real,
      forged('../outside/victim.txt'),
      forged(victim),
      forged('x/../../outside/victim.txt'),
      forged('a/\0b'),
    ];
    m.createdDirs = ['../outside/emptydir', outDir];
    writeManifest(1, m);
    const r = await undo(j);
    expect(readFileSync(victim, 'utf8')).toBe('precious\n');
    expect(existsSync(outDir)).toBe(true);
    expect(r.restored).toEqual(['a.txt']);
    expect(r.conflicts.filter((c) => c.reason === 'unsafe_path')).toHaveLength(6);
    expect(r.complete).toBe(false);
  });

  it('beforeWrite refuses a file over 10 MiB and the tool does not write', async () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    writeFileSync(p('big.bin'), big);
    const j = await open();
    j.beginTurn(1);
    await expect(j.beforeWrite(p('big.bin'))).rejects.toThrow(/too large/i);
    expect(readdirSync(turnDir(1)).filter((n) => n.endsWith('.bak'))).toEqual([]);

    // and through a real tool: the journal says no, the tool does not write
    const small = await open({ limits: { maxFileBytes: 10 } }, SID2);
    small.beginTurn(1);
    writeFileSync(p('c.txt'), '0123456789-more-than-ten-bytes\n');
    const ctx = { ...(await makeCtx(box)), checkpoint: small };
    const args = { path: 'c.txt', content: 'new\n' };
    const d = await writeFileTool.describe(args, ctx);
    const out = await writeFileTool.run(args, { ...ctx, fingerprint: d.fingerprint! });
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/checkpoint refused/);
    expect(readFileSync(p('c.txt'), 'utf8')).toBe('0123456789-more-than-ten-bytes\n');
  });

  it('shellRan is recorded and reported so the UI can say it cannot be undone', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    j.noteShell();
    await agentWrite(j, 'a.txt', 'a1\n');
    j.beginTurn(2);
    j.noteShell(); // a turn with a shell command and nothing else
    const shellOnly = await undo(j);
    expect(shellOnly).toMatchObject({ turn: 2, shellRan: true, restored: [], removed: [] });
    expect(shellOnly.complete).toBe(true);
    const r = await undo(j);
    expect(r).toMatchObject({ turn: 1, shellRan: true, restored: ['a.txt'] });
    expect(readManifest(1)['shellRan']).toBe(true);
  });

  it('the journal survives a process restart (reopen and undo)', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const first = await open();
    first.beginTurn(1);
    await agentWrite(first, 'a.txt', 'a1\n');
    await agentWrite(first, 'new.txt', 'n\n');
    const second = await open(); // a new process: nothing in memory
    const r = await undo(second);
    expect(r.turn).toBe(1);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a0\n');
    expect(existsSync(p('new.txt'))).toBe(false);
    expect(await (await open()).undoLastTurn()).toBeUndefined(); // undone stays undone
  });

  it('backups are 0600, the manifest too, the directories 0700', async () => {
    writeFileSync(p('a.txt'), 'API_KEY=hunter2\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'x\n');
    const baks = readdirSync(turnDir(1)).filter((n) => n.endsWith('.bak'));
    expect(baks).toHaveLength(1);
    for (const n of [...baks, 'manifest.json']) expect(mode(join(turnDir(1), n))).toBe(0o600);
    for (const d of [turnDir(1), sessionDir(), join(data, 'checkpoints')])
      expect(mode(d)).toBe(0o700);
    expect(mode(data)).toBe(0o700);
  });

  it('undo with nothing to undo returns undefined', async () => {
    const j = await open();
    expect(await j.undoLastTurn()).toBeUndefined();
    j.beginTurn(1);
    expect(await j.undoLastTurn()).toBeUndefined(); // a turn that wrote nothing is not an undo step
  });

  it('NOOP_CHECKPOINT does nothing and never throws', async () => {
    NOOP_CHECKPOINT.beginTurn(1);
    await NOOP_CHECKPOINT.beforeWrite(p('a.txt'));
    await NOOP_CHECKPOINT.afterWrite(p('a.txt'));
    NOOP_CHECKPOINT.noteDirCreated(p('d'));
    NOOP_CHECKPOINT.noteShell();
    expect(await NOOP_CHECKPOINT.undoLastTurn()).toBeUndefined();
    expect(await NOOP_CHECKPOINT.undoLastTurn({ force: true })).toBeUndefined();
  });
});

describe('Journal: a late write belongs to the turn that started it', () => {
  it('a write of an abandoned tool that lands after the next beginTurn is journaled under its own turn', async () => {
    writeFileSync(p('late.txt'), 'before\n');
    const j = await open();
    j.beginTurn(1);
    const hook = j.hookFor(1, 'call_1');
    j.beginTurn(2);
    await hook.beforeWrite(p('late.txt')); // the abandoned tool of turn 1 saves now
    writeFileSync(p('late.txt'), 'after\n');
    await hook.afterWrite(p('late.txt'));
    expect(existsSync(manifestFile(2))).toBe(false);
    const r = await undo(j);
    expect(r.turn).toBe(1);
    expect(readFileSync(p('late.txt'), 'utf8')).toBe('before\n');
  });

  it('a late write into a turn that is already undone is refused (the tool does not write)', async () => {
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'x');
    const hook = j.hookFor(1, 'c');
    await undo(j);
    j.beginTurn(2);
    await expect(hook.beforeWrite(p('b.txt'))).rejects.toThrow(/already undone/);
  });
});

describe('Journal: the user comes first', () => {
  it('a file the user changed between two writes of the agent in one turn is not clobbered by undo', async () => {
    writeFileSync(p('a.txt'), 'v0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'v1\n');
    writeFileSync(p('a.txt'), 'v1\nuser line\n'); // the user saves between two tool calls
    await agentWrite(j, 'a.txt', 'v1\nuser line\nv2\n'); // the agent builds on it
    const r = await undo(j);
    expect(r.conflicts).toEqual([{ path: 'a.txt', reason: 'modified_after' }]);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('v1\nuser line\nv2\n');
  });

  it('a file replaced by a directory or a symlink after the agent wrote it is a conflict, never followed or removed', async () => {
    writeFileSync(join(box.outside, 'victim.txt'), 'precious\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'new1.txt', 'x');
    await agentWrite(j, 'new2.txt', 'y');
    rmSync(p('new1.txt'));
    mkdirSync(p('new1.txt'));
    writeFileSync(p('new1.txt/inner'), 'z');
    rmSync(p('new2.txt'));
    symlinkSync(join(box.outside, 'victim.txt'), p('new2.txt'));
    const r = await undo(j);
    expect(r.conflicts.map((c) => c.path).sort()).toEqual(['new1.txt', 'new2.txt']);
    expect(readFileSync(join(box.outside, 'victim.txt'), 'utf8')).toBe('precious\n');
    expect(readFileSync(p('new1.txt/inner'), 'utf8')).toBe('z');
    expect(lstatSync(p('new2.txt')).isSymbolicLink()).toBe(true);
    const f = await undo(j, { force: true });
    expect(f.complete).toBe(false); // even force never removes a directory or follows a link
    expect(readFileSync(join(box.outside, 'victim.txt'), 'utf8')).toBe('precious\n');
    expect(existsSync(p('new1.txt/inner'))).toBe(true);
  });

  it('a file swapped for a symlink to the outside between the check and the restore is not written through', async () => {
    const victim = join(box.outside, 'victim.txt');
    writeFileSync(victim, 'precious\n');
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open({
      beforeMutate: () => {
        rmSync(p('a.txt'));
        symlinkSync(victim, p('a.txt'));
      },
    });
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    const r = await undo(j);
    expect(readFileSync(victim, 'utf8')).toBe('precious\n');
    expect(r.conflicts).toHaveLength(1);
    expect(r.restored).toEqual([]);
    expect(lstatSync(p('a.txt')).isSymbolicLink()).toBe(true);
  });

  it('a directory swapped for a symlink to the outside between the check and the removal: the file outside survives', async () => {
    mkdirSync(p('sub'));
    const j = await open({
      beforeMutate: () => {
        renameSync(p('sub'), p('sub_moved'));
        symlinkSync(box.outside, p('sub'));
        writeFileSync(join(box.outside, 'f.txt'), 'agent\n'); // even a look-alike with the same content
      },
    });
    j.beginTurn(1);
    await agentWrite(j, 'sub/f.txt', 'agent\n');
    const r = await undo(j);
    expect(readFileSync(join(box.outside, 'f.txt'), 'utf8')).toBe('agent\n');
    expect(r.removed).toEqual([]);
    expect(r.conflicts).toEqual([{ path: 'sub/f.txt', reason: 'unsafe_path' }]);
  });

  it('a created file that the user edits between the check and the removal survives (claimed, verified, put back)', async () => {
    const j = await open({
      beforeMutate: () => writeFileSync(p('new.txt'), 'the user got there first\n'),
    });
    j.beginTurn(1);
    await agentWrite(j, 'new.txt', 'agent\n');
    const r = await undo(j);
    expect(readFileSync(p('new.txt'), 'utf8')).toBe('the user got there first\n');
    expect(r.conflicts).toEqual([{ path: 'new.txt', reason: 'modified_after' }]);
    expect(r.removed).toEqual([]);
    expect(readdirSync(box.proj).filter((n) => n.startsWith('.frapto-'))).toEqual([]);
  });

  it('a file whose agent write was recorded but never finished (crash) is a conflict only if it is not the original any more', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    writeFileSync(p('b.txt'), 'b0\n');
    const j = await open();
    j.beginTurn(1);
    await j.beforeWrite(p('a.txt')); // crash before the write
    await j.beforeWrite(p('b.txt'));
    writeFileSync(p('b.txt'), 'b1\n'); // crash after the write, before afterWrite
    const reopened = await open();
    const r = await undo(reopened);
    expect(r.unchanged).toEqual(['a.txt']);
    expect(r.conflicts).toEqual([{ path: 'b.txt', reason: 'modified_after' }]);
    expect(readFileSync(p('b.txt'), 'utf8')).toBe('b1\n');
    const f = await undo(reopened, { force: true });
    expect(f.restored).toEqual(['b.txt']);
    expect(readFileSync(p('b.txt'), 'utf8')).toBe('b0\n');
  });

  it('a crash in the middle of an undo leaves a journal that finishes the job when asked again', async () => {
    for (const n of ['a', 'b', 'c']) writeFileSync(p(`${n}.txt`), `${n}0\n`);
    let calls = 0;
    const crashing = await open({
      beforeMutate: () => {
        if (++calls === 2) throw new Error('simulated crash');
      },
    });
    crashing.beginTurn(1);
    for (const n of ['a', 'b', 'c']) await agentWrite(crashing, `${n}.txt`, `${n}1\n`);
    await expect(crashing.undoLastTurn()).rejects.toThrow(/simulated crash/);
    const states = ['a', 'b', 'c'].map((n) => readFileSync(p(`${n}.txt`), 'utf8'));
    expect(states.filter((s) => s.endsWith('0\n'))).toHaveLength(1); // exactly one was restored
    const r = await undo(await open());
    expect(r.complete).toBe(true);
    expect(r.restored.length + r.unchanged.length).toBe(3);
    for (const n of ['a', 'b', 'c']) expect(readFileSync(p(`${n}.txt`), 'utf8')).toBe(`${n}0\n`);
  });

  it('a file the agent deleted (afterWrite sees nothing) is brought back with its mode', async () => {
    writeFileSync(p('gone.txt'), 'keep me\n');
    chmodSync(p('gone.txt'), 0o640);
    const j = await open();
    j.beginTurn(1);
    await j.beforeWrite(p('gone.txt'));
    rmSync(p('gone.txt'));
    await j.afterWrite(p('gone.txt'));
    const r = await undo(j);
    expect(r.restored).toEqual(['gone.txt']);
    expect(readFileSync(p('gone.txt'), 'utf8')).toBe('keep me\n');
    expect(mode(p('gone.txt'))).toBe(0o640);
  });

  it('two sessions of one project keep separate journals', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const one = await open({}, SID);
    const two = await open({}, SID2);
    one.beginTurn(1);
    await agentWrite(one, 'a.txt', 'one\n');
    expect(await two.undoLastTurn()).toBeUndefined();
    two.beginTurn(1);
    await agentWrite(two, 'a.txt', 'two\n'); // session two builds on session one's file
    const r = await undo(one);
    expect(r.conflicts).toEqual([{ path: 'a.txt', reason: 'modified_after' }]); // not clobbered
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('two\n');
  });
});

describe('Journal: a tampered journal cannot reach what the workspace forbids', () => {
  async function forge(
    rel: string,
    content: string,
    o: { existed?: boolean } = {},
  ): Promise<{
    j: Journal;
    undoIt: (u?: Parameters<Journal['undoLastTurn']>[0]) => Promise<UndoReport>;
  }> {
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'real.txt', 'x');
    const sha = (await import('node:crypto')).createHash('sha256').update(content).digest('hex');
    const m = readManifest(1) as { files: Record<string, unknown>[] };
    m.files.push({
      rel,
      existed: o.existed ?? false,
      mode: null,
      sha256Before: null,
      sha256After: sha,
    });
    writeManifest(1, m);
    return { j, undoIt: (u) => undo(j, u) };
  }

  it('a path that goes through a symlink (to the outside, or to another place inside) is refused', async () => {
    mkdirSync(p('realdir'));
    writeFileSync(p('realdir/f.txt'), 'inner\n');
    writeFileSync(join(box.outside, 'victim.txt'), 'precious\n');
    symlinkSync(box.outside, p('outdir'));
    symlinkSync(p('realdir'), p('linkdir'));
    const { j } = await forge('outdir/victim.txt', 'precious\n');
    const m = readManifest(1) as { files: Record<string, unknown>[] };
    const f = m.files[1]!;
    m.files.push({ ...f, rel: 'linkdir/f.txt', sha256After: f['sha256After'] as string });
    writeManifest(1, m);
    const r = await undo(j);
    expect(r.conflicts.map((c) => c.reason)).toEqual(['unsafe_path', 'unsafe_path']);
    expect(readFileSync(join(box.outside, 'victim.txt'), 'utf8')).toBe('precious\n');
    expect(readFileSync(p('realdir/f.txt'), 'utf8')).toBe('inner\n');
  });

  it('a protected location (the Frapto run directory) is refused, even with confirm and force', async () => {
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{"token":"t"}');
    const { j } = await forge('fh/run/relay.json', '{"token":"t"}');
    const r = await undo(j, { force: true, confirm: () => true });
    expect(r.conflicts).toEqual([{ path: 'fh/run/relay.json', reason: 'unsafe_path' }]);
    expect(existsSync(join(box.fh, 'run', 'relay.json'))).toBe(true);
  });

  it('git internals, exec configs and .env files are not restored without a confirmation; with one they are', async () => {
    mkdirSync(p('.git/hooks'), { recursive: true });
    mkdirSync(p('.husky'));
    writeFileSync(p('.git/hooks/pre-commit'), 'evil\n');
    writeFileSync(p('.husky/pre-push'), 'evil\n');
    writeFileSync(p('.env'), 'SECRET=1\n');
    const { j } = await forge('.git/hooks/pre-commit', 'evil\n');
    const sha = (await import('node:crypto')).createHash('sha256').update('evil\n').digest('hex');
    const sha2 = (await import('node:crypto'))
      .createHash('sha256')
      .update('SECRET=1\n')
      .digest('hex');
    const m = readManifest(1) as { files: Record<string, unknown>[] };
    const base = m.files[1]!;
    m.files.push({ ...base, rel: '.husky/pre-push', sha256After: sha });
    m.files.push({ ...base, rel: '.env', sha256After: sha2 });
    writeManifest(1, m);
    const refused = await undo(j);
    expect(refused.conflicts.map((c) => c.reason)).toEqual([
      'needs_confirmation',
      'needs_confirmation',
      'needs_confirmation',
    ]);
    expect(existsSync(p('.git/hooks/pre-commit'))).toBe(true);
    const asked: string[] = [];
    const ok = await undo(j, {
      confirm: (req) => {
        asked.push(`${req.path}:${req.flags.join(',')}`);
        return req.path !== '.env'; // the person says no to one of them
      },
    });
    expect(ok.removed.sort()).toEqual(['.git/hooks/pre-commit', '.husky/pre-push']);
    expect(ok.conflicts).toEqual([{ path: '.env', reason: 'needs_confirmation' }]);
    expect(
      asked.some((a) => a.startsWith('.git/hooks/pre-commit:') && a.includes('git_internal')),
    ).toBe(true);
    expect(existsSync(p('.env'))).toBe(true);
  });

  it('a backup that was swapped, truncated or removed is never restored', async () => {
    for (const n of ['a', 'b', 'c']) writeFileSync(p(`${n}.txt`), `${n}0\n`);
    const j = await open();
    j.beginTurn(1);
    for (const n of ['a', 'b', 'c']) await agentWrite(j, `${n}.txt`, `${n}1\n`);
    const baks = readdirSync(turnDir(1))
      .filter((n) => n.endsWith('.bak'))
      .sort();
    writeFileSync(join(turnDir(1), baks[0]!), 'X0\n'); // swapped content, same size: only the hash gives it away
    writeFileSync(join(turnDir(1), baks[1]!), ''); // truncated (disk full)
    rmSync(join(turnDir(1), baks[2]!));
    const r = await undo(j);
    expect(r.conflicts.map((c) => c.reason)).toEqual([
      'backup_unusable',
      'backup_unusable',
      'backup_unusable',
    ]);
    for (const n of ['a', 'b', 'c']) expect(readFileSync(p(`${n}.txt`), 'utf8')).toBe(`${n}1\n`);
  });

  it('a manifest that is not valid is set aside, nothing is changed, and the turn before it can still be undone', async () => {
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    j.beginTurn(2);
    await agentWrite(j, 'b.txt', 'b\n');
    writeFileSync(manifestFile(2), '{"v":1,"turn":2,"files":"nope"');
    await expect(j.undoLastTurn()).rejects.toThrow(JournalError);
    expect(existsSync(p('b.txt'))).toBe(true);
    const r = await undo(j);
    expect(r.turn).toBe(1);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a0\n');
    expect(j.warnings.join(' ')).toMatch(/turn 2/);
  });

  it('a manifest of another shape (unknown version, wrong turn, 100000 entries, huge file) is refused, not trusted', async () => {
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'a.txt', 'a1\n');
    const m = readManifest(1);
    const cases: unknown[] = [
      { ...m, v: 2 },
      { ...m, turn: 7 },
      { ...m, files: Array.from({ length: 100_000 }, () => ({})) },
      { ...m, files: [{ rel: 5 }] },
      { ...m, createdDirs: 'x' },
    ];
    for (const bad of cases) {
      writeManifest(1, bad);
      await expect(j.undoLastTurn()).rejects.toThrow(JournalError);
      mkdirSync(turnDir(1), { recursive: true, mode: 0o700 });
      writeManifest(1, m);
    }
    writeFileSync(manifestFile(1), 'x'.repeat(4 * 1024 * 1024));
    await expect(j.undoLastTurn()).rejects.toThrow(JournalError);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('a1\n');
  });
});

describe('Journal: it fails closed and stays bounded', () => {
  it('a journal that cannot be written stops the write: the tool does not run, the file is untouched', async () => {
    writeFileSync(p('a.txt'), 'keep\n');
    const j = await open();
    j.beginTurn(1);
    mkdirSync(sessionDir(), { recursive: true });
    writeFileSync(turnDir(1), 'a file where the directory should be'); // disk trouble, simulated
    const ctx = { ...(await makeCtx(box)), checkpoint: j };
    const args = { path: 'a.txt', content: 'new\n' };
    const d = await writeFileTool.describe(args, ctx);
    const out = await writeFileTool.run(args, { ...ctx, fingerprint: d.fingerprint! });
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/checkpoint refused/);
    expect(out.content).not.toContain(data);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('keep\n');
  });

  it('beginTurn fails when the journal directory was replaced by a link (the loop then reports hook_failed)', async () => {
    const j = await open();
    j.beginTurn(1);
    rmSync(sessionDir(), { recursive: true });
    symlinkSync(box.outside, sessionDir());
    expect(() => j.beginTurn(2)).toThrow(JournalError);
    expect(readdirSync(box.outside)).toEqual([]);
  });

  it('open refuses a bad session id, a link in the way and a data directory of another kind', async () => {
    const ws = await openWorkspace(box);
    for (const sessionId of ['../x', 's_short', '', 'latest', 's_aaaaaaaaaaaaaaa/']) {
      await expect(
        Journal.open({ dataDir: data, root: box.proj, sessionId, workspace: ws }),
      ).rejects.toThrow(JournalError);
    }
    mkdirSync(data, { recursive: true });
    symlinkSync(box.outside, join(data, 'checkpoints'));
    await expect(open()).rejects.toThrow(JournalError);
    rmSync(join(data, 'checkpoints'));
    await expect(
      Journal.open({ dataDir: '', root: box.proj, sessionId: SID, workspace: ws }),
    ).rejects.toThrow(JournalError);
    await expect(
      Journal.open({ dataDir: 'relative/dir', root: box.proj, sessionId: SID, workspace: ws }),
    ).rejects.toThrow(JournalError);
  });

  it('open refuses a root that is not the workspace root', async () => {
    const ws = await openWorkspace(box);
    await expect(
      Journal.open({ dataDir: data, root: box.outside, sessionId: SID, workspace: ws }),
    ).rejects.toThrow(/workspace/);
  });

  it('too many files, or too many bytes, in one turn: the next write is refused', async () => {
    for (const n of ['a', 'b', 'c']) writeFileSync(p(`${n}.txt`), `${n}0 padding padding\n`);
    const files = await open({ limits: { maxTurnFiles: 2 } }, SID);
    files.beginTurn(1);
    await agentWrite(files, 'a.txt', 'x');
    await agentWrite(files, 'b.txt', 'x');
    await agentWrite(files, 'a.txt', 'y'); // the same file again is not a new entry
    await expect(files.beforeWrite(p('c.txt'))).rejects.toThrow(/too many files/);
    for (const n of ['a', 'b']) writeFileSync(p(`${n}.txt`), `${n}0 padding padding\n`);
    const bytes = await open({ limits: { maxTurnBytes: 30 } }, SID2);
    bytes.beginTurn(1);
    await agentWrite(bytes, 'a.txt', 'x');
    await expect(bytes.beforeWrite(p('b.txt'))).rejects.toThrow(/too much data/);
  });

  it('old turns and old sessions are cleaned up; recent ones and other projects are not touched', async () => {
    const old = await open({}, SID2);
    old.beginTurn(1);
    await agentWrite(old, 'a.txt', 'x');
    const longAgo = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    utimesSync(sessionDir(SID2), longAgo, longAgo);
    const other = join(data, 'checkpoints', 'ffffffffffffffff', SID);
    mkdirSync(other, { recursive: true });
    utimesSync(other, longAgo, longAgo);
    const j = await open({ limits: { keepTurns: 2 } });
    expect(existsSync(sessionDir(SID2))).toBe(false); // too old
    expect(existsSync(other)).toBe(true); // another project: not ours to judge
    for (const t of [1, 2, 3, 4]) {
      j.beginTurn(t);
      await agentWrite(j, `f${t}.txt`, 'x');
    }
    j.beginTurn(5);
    expect(readdirSync(sessionDir()).sort()).toEqual(['3', '4']);
  });

  it('a write outside the workspace is not journaled, not touched, and is reported as not undoable', async () => {
    const target = join(box.outside, 'out.txt');
    writeFileSync(target, 'o0\n');
    writeFileSync(p('a.txt'), 'a0\n');
    const j = await open();
    j.beginTurn(1);
    await j.beforeWrite(target);
    writeFileSync(target, 'o1\n');
    await j.afterWrite(target);
    await agentWrite(j, 'a.txt', 'a1\n');
    // one copy only (a.txt): the file outside the workspace was not copied
    expect(readdirSync(turnDir(1)).filter((n) => n.endsWith('.bak'))).toHaveLength(1);
    const r = await undo(j);
    expect(r.outside).toEqual([target]);
    expect(r.restored).toEqual(['a.txt']);
    expect(readFileSync(target, 'utf8')).toBe('o1\n');
  });

  it('what is journaled and what is thrown never carries file content or the data directory', async () => {
    writeFileSync(p('a.txt'), 'TOP-SECRET-VALUE\n');
    const j = await open({ limits: { maxFileBytes: 4 } });
    j.beginTurn(1);
    const e = await j.beforeWrite(p('a.txt')).then(
      () => undefined,
      (x: unknown) => x as Error,
    );
    expect(e?.message).toBeTruthy();
    expect(e?.message).not.toContain('TOP-SECRET');
    expect(e?.message).not.toContain(data);
    expect(e?.message).not.toContain(box.proj);
    const ok = await open({}, SID2);
    ok.beginTurn(1);
    await agentWrite(ok, 'a.txt', 'x');
    const report = await undo(ok);
    expect(JSON.stringify(report)).not.toContain('TOP-SECRET');
    expect(readFileSync(manifestFile(1, SID2), 'utf8')).not.toContain('TOP-SECRET');
    // the copy is outside the workspace
    expect(existsSync(join(box.proj, 'data'))).toBe(false);
    expect(data.startsWith(box.proj)).toBe(false);
  });

  it('a created file whose directory was moved away is left alone: it is not at the journaled place any more', async () => {
    mkdirSync(p('d'));
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'd/f.txt', 'x');
    renameSync(p('d'), p('d2'));
    const r = await undo(j);
    expect(r).toMatchObject({ removed: [], conflicts: [], unchanged: ['d/f.txt'] });
    expect(readFileSync(p('d2/f.txt'), 'utf8')).toBe('x'); // never searched for, never removed elsewhere
  });

  it('an overwritten file whose directory was moved away is reported as missing and not restored into the new place', async () => {
    mkdirSync(p('d'));
    writeFileSync(p('d/f.txt'), 'f0');
    const j = await open();
    j.beginTurn(1);
    await agentWrite(j, 'd/f.txt', 'f1');
    renameSync(p('d'), p('d2'));
    const r = await undo(j);
    expect(r.conflicts).toEqual([{ path: 'd/f.txt', reason: 'missing' }]);
    expect(readFileSync(p('d2/f.txt'), 'utf8')).toBe('f1');
    expect(existsSync(p('d'))).toBe(false);
  });
});

describe('Journal in the real loop and with the real tools', () => {
  const call = (name: string, args: unknown, id: string): ToolCall => ({
    id,
    name,
    argsJson: JSON.stringify(args),
  });

  function backendOf(rounds: ToolCall[][]): ChatBackend {
    let n = 0;
    return {
      stream() {
        const calls = rounds[n++] ?? [];
        return (async function* (): AsyncGenerator<ChatEvent> {
          if (calls.length > 0) {
            yield { type: 'done', finishReason: 'tool_calls', toolCalls: calls, partial: false };
          } else {
            yield { type: 'text', delta: 'done' };
            yield { type: 'done', finishReason: 'stop', toolCalls: [], partial: false };
          }
        })();
      },
    };
  }

  it('turns, tool call ids and the bound hook reach the tools; undo reverts what the tools wrote', async () => {
    writeFileSync(p('a.txt'), 'one two\n');
    const j = await open();
    const seen: Array<{ turn: number; id: string; same: boolean }> = [];
    const spy: Tool<Record<string, never>> = {
      name: 'spy',
      description: 'spy',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'read',
      trust: 'local',
      parse: () => ({}),
      describe: () => Promise.resolve({ summary: 'spy', paths: [] }),
      run: (_a: Record<string, never>, ctx: ToolContext): Promise<ToolOutput> => {
        seen.push({ turn: ctx.turn, id: ctx.toolCallId, same: ctx.checkpoint === j });
        return Promise.resolve({ content: 'ok' });
      },
    };
    const ws = await openWorkspace(box);
    const mk = (rounds: ToolCall[][]): AgentDeps => ({
      backend: backendOf(rounds),
      model: 'frapto/auto',
      tools: new ToolRegistry([writeFileTool, editFileTool, spy as unknown as Tool]),
      gate: { decide: () => ({ kind: 'allow' }), remember: () => undefined },
      approver: { request: () => Promise.resolve('approve') },
      limits: DEFAULT_LIMITS,
      redact: createRedactor([]),
      systemPrompt: 'SYSTEM',
      context: {
        workspace: ws,
        cwd: box.proj,
        checkpoint: j,
        limits: DEFAULT_LIMITS,
        env: { passthrough: [] },
      },
      checkpoint: j,
    });
    const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
    const run = (rounds: ToolCall[][]) =>
      runTurn(mk(rounds), state, 'go', new AbortController().signal, () => undefined);
    const r1 = await run([
      [
        call('spy', {}, 'c1'),
        call('edit_file', { path: 'a.txt', old_string: 'two', new_string: '2' }, 'c2'),
        call('write_file', { path: 'new/dir/b.txt', content: 'b\n' }, 'c3'),
      ],
    ]);
    expect(r1.stopReason).toBe('complete');
    expect(seen).toEqual([{ turn: 1, id: 'c1', same: false }]);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('one 2\n');
    const r2 = await run([[call('write_file', { path: 'a.txt', content: 'second\n' }, 'c4')]]);
    expect(r2.stopReason).toBe('complete');
    expect((await undo(j)).turn).toBe(2);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('one 2\n');
    const last = await undo(j);
    expect(last.turn).toBe(1);
    expect(last.removed.sort()).toEqual(['new/dir/b.txt']);
    expect(readFileSync(p('a.txt'), 'utf8')).toBe('one two\n');
    expect(existsSync(p('new'))).toBe(false); // the directories write_file created are gone too
  });

  it('a checkpoint hook that cannot be made for a call: the tool does not run and the model is told', async () => {
    const j = await open();
    let ran = 0;
    const spy: Tool<Record<string, never>> = {
      name: 'spy',
      description: 'spy',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      kind: 'write',
      trust: 'local',
      parse: () => ({}),
      describe: () => Promise.resolve({ summary: 'spy', paths: [] }),
      run: (): Promise<ToolOutput> => {
        ran++;
        return Promise.resolve({ content: 'ok' });
      },
    };
    const ws = await openWorkspace(box);
    const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
    const events: string[] = [];
    const r = await runTurn(
      {
        backend: backendOf([[call('spy', {}, 'c1')]]),
        model: 'm',
        tools: new ToolRegistry([spy as unknown as Tool]),
        gate: { decide: () => ({ kind: 'allow' }), remember: () => undefined },
        approver: { request: () => Promise.resolve('approve') },
        limits: DEFAULT_LIMITS,
        redact: createRedactor([]),
        systemPrompt: 'S',
        context: {
          workspace: ws,
          cwd: box.proj,
          checkpoint: j,
          limits: DEFAULT_LIMITS,
          env: { passthrough: [] },
        },
        checkpoint: {
          beginTurn: () => undefined,
          hookFor: () => {
            throw new Error('no hook');
          },
        },
      },
      state,
      'go',
      new AbortController().signal,
      (e) => void events.push(e.type === 'tool_completed' && e.isError ? 'tool_error' : e.type),
    );
    expect(r.stopReason).toBe('complete');
    expect(ran).toBe(0);
    expect(events).toContain('tool_error');
    const tool = state.history.find((m) => m.role === 'tool');
    expect(tool?.role === 'tool' && tool.content).toMatch(/checkpoint .* could not be prepared/);
  });

  it('a turn whose checkpoint cannot begin does not run (hook_failed) and nothing is written', async () => {
    const j = await open();
    j.beginTurn(1);
    rmSync(sessionDir(), { recursive: true });
    symlinkSync(box.outside, sessionDir());
    const ws = await openWorkspace(box);
    const events: string[] = [];
    const state: AgentState = { history: [], turn: 0, totalTokens: 0, tainted: false };
    const r = await runTurn(
      {
        backend: backendOf([[call('write_file', { path: 'z.txt', content: 'z' }, 'c1')]]),
        model: 'm',
        tools: new ToolRegistry([writeFileTool]),
        gate: { decide: () => ({ kind: 'allow' }), remember: () => undefined },
        approver: { request: () => Promise.resolve('approve') },
        limits: DEFAULT_LIMITS,
        redact: createRedactor([]),
        systemPrompt: 'S',
        context: {
          workspace: ws,
          cwd: box.proj,
          checkpoint: j,
          limits: DEFAULT_LIMITS,
          env: { passthrough: [] },
        },
        checkpoint: j,
      },
      state,
      'go',
      new AbortController().signal,
      (e) => void events.push(e.type === 'error' ? `error:${e.code}` : e.type),
    );
    expect(r.stopReason).toBe('error');
    expect(events).toContain('error:hook_failed');
    expect(existsSync(p('z.txt'))).toBe(false);
  });
});
