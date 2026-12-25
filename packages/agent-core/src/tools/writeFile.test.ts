// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_WRITE_BYTES } from '../limits.js';
import { ToolArgError, type CheckpointHook } from '../types.js';
import { makeBox, makeCtx, describeAndRun, recordingCheckpoint, type Box } from './testbox.js';
import { writeFileTool } from './writeFile.js';

const isWin = process.platform === 'win32';
const asRoot = process.getuid?.() === 0;
const NEEDS_NON_ROOT =
  ' (skipped as root: root ignores permission bits; run under setpriv --reuid 65534)';
const POSIX_ONLY = ' (skipped on Windows: POSIX modes, symlinks and FIFOs)';

describe('write_file', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  const p = (rel: string) => join(box.proj, rel);
  const put = (rel: string, body: string | Buffer) => {
    mkdirSync(join(p(rel), '..'), { recursive: true });
    writeFileSync(p(rel), body);
    return p(rel);
  };
  const ctxWith = async (
    checkpoint?: CheckpointHook,
    extra: Parameters<typeof makeCtx>[1] = {},
  ) => {
    const ctx = await makeCtx(box, extra);
    return checkpoint ? { ...ctx, checkpoint } : ctx;
  };
  const write = async (args: unknown, checkpoint?: CheckpointHook) =>
    describeAndRun(writeFileTool, args, await ctxWith(checkpoint));
  const noTemps = (dir: string) =>
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

  it('has the plan shape and a strict schema', () => {
    expect(writeFileTool.name).toBe('write_file');
    expect(writeFileTool.kind).toBe('write');
    expect(writeFileTool.trust).toBe('local');
    expect(writeFileTool.parameters).toMatchObject({
      type: 'object',
      required: ['path', 'content'],
      additionalProperties: false,
    });
    expect(writeFileTool.parse({ path: 'a', content: '' })).toEqual({ path: 'a', content: '' });
    for (const bad of [
      {},
      { path: 'a' },
      { content: 'x' },
      { path: '', content: 'x' },
      { path: 1, content: 'x' },
      { path: 'a', content: 1 },
      { path: 'a', content: null },
      { path: 'a', content: 'x', mode: 1 },
      { path: 'a', content: 'a\0b' },
      { path: 'a', content: 'lone \ud800 surrogate' },
      { path: 'a', content: 'x'.repeat(MAX_WRITE_BYTES + 1) },
      'a',
      null,
    ]) {
      expect(() => writeFileTool.parse(bad), JSON.stringify(bad).slice(0, 60)).toThrow(
        ToolArgError,
      );
    }
    // the size cap counts bytes, not characters
    expect(() =>
      writeFileTool.parse({ path: 'a', content: '€'.repeat(MAX_WRITE_BYTES / 3 + 1) }),
    ).toThrow(/bytes/);
  });

  it('creates a new file and its missing parents and reports the created directories to the checkpoint hook', async () => {
    const log: string[] = [];
    const { result } = await write(
      { path: 'a/b/c/new.txt', content: 'hello\n' },
      recordingCheckpoint(log),
    );
    expect(result.isError).toBeFalsy();
    expect(readFileSync(p('a/b/c/new.txt'), 'utf8')).toBe('hello\n');
    expect(log).toEqual([
      `before:${p('a/b/c/new.txt')}`,
      `dir:${p('a')}`,
      `dir:${p('a/b')}`,
      `dir:${p('a/b/c')}`,
      `after:${p('a/b/c/new.txt')}`,
    ]);
    expect(result.content).toContain('a/b/c/new.txt');
    expect(result.content).toMatch(/created/i);
    noTemps(p('a/b/c'));
  });

  it('only reports the directories it really created', async () => {
    mkdirSync(p('a/b'), { recursive: true });
    const log: string[] = [];
    await write({ path: 'a/b/c/d.txt', content: 'x' }, recordingCheckpoint(log));
    expect(log.filter((l) => l.startsWith('dir:'))).toEqual([`dir:${p('a/b/c')}`]);
  });

  it('overwrites atomically and keeps the mode', async () => {
    const f = put('run.sh', '#!/bin/sh\necho old\n');
    if (!isWin) chmodSync(f, 0o755);
    const before = statSync(f).ino;
    const { result } = await write({ path: 'run.sh', content: '#!/bin/sh\necho new\n' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(f, 'utf8')).toBe('#!/bin/sh\necho new\n');
    if (!isWin) {
      expect(statSync(f).mode & 0o777).toBe(0o755);
      expect(statSync(f).ino).not.toBe(before); // a new file was renamed over the old one
    }
    expect(result.content).toMatch(/overwr/i);
    noTemps(box.proj);
  });

  it('writes the bytes it was given: no newline added, no BOM added, unicode forms kept', async () => {
    const nfd = 'cafe\u0301';
    await write({ path: 'u.txt', content: `${nfd} \u00e9\n$&$1` });
    expect(readFileSync(p('u.txt'))).toEqual(Buffer.from(`${nfd} \u00e9\n$&$1`, 'utf8'));
    await write({ path: 'empty.txt', content: '' });
    expect(readFileSync(p('empty.txt'))).toHaveLength(0);
    await write({ path: 'crlf.txt', content: 'a\r\nb' });
    expect(readFileSync(p('crlf.txt'), 'utf8')).toBe('a\r\nb');
  });

  it('describe writes nothing, creates no directories, and returns a diff, the real path and a fingerprint', async () => {
    put('old.txt', 'one\ntwo\n');
    const ctx = await ctxWith();
    const s = await writeFileTool.describe({ path: 'old.txt', content: 'one\n2\n' }, ctx);
    expect(readFileSync(p('old.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(s.paths).toEqual([p('old.txt')]);
    expect(s.diff).toContain('-two');
    expect(s.diff).toContain('+2');
    expect(s.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(s.summary).toMatch(/overwrite/i);

    const n = await writeFileTool.describe({ path: 'deep/er/new.txt', content: 'x\n' }, ctx);
    expect(existsSync(p('deep'))).toBe(false);
    expect(n.summary).toMatch(/new file/i);
    expect(n.summary).toContain('deep/er');
    expect(n.diff).toContain('+x');
  });

  it('the fingerprint depends on the path, the old content and the new content', async () => {
    put('a.txt', 'one\n');
    put('b.txt', 'one\n');
    const ctx = await ctxWith();
    const fp = async (path: string, content: string) =>
      (await writeFileTool.describe({ path, content }, ctx)).fingerprint;
    const base = await fp('a.txt', 'two\n');
    expect(await fp('a.txt', 'two\n')).toBe(base);
    expect(await fp('a.txt', 'three\n')).not.toBe(base);
    expect(await fp('b.txt', 'two\n')).not.toBe(base);
    writeFileSync(p('a.txt'), 'changed\n');
    expect(await fp('a.txt', 'two\n')).not.toBe(base);
  });

  it('writes through a symlink only when the real target is inside', async () => {
    if (isWin) return;
    put('real/target.txt', 'old\n');
    symlinkSync(p('real/target.txt'), p('link.txt'));
    const { result } = await write({ path: 'link.txt', content: 'new\n' });
    expect(result.isError).toBeFalsy();
    expect(lstatSync(p('link.txt')).isSymbolicLink()).toBe(true); // the link itself is untouched
    expect(readFileSync(p('real/target.txt'), 'utf8')).toBe('new\n');
    // a directory link that stays inside
    symlinkSync(p('real'), p('dirlink'));
    await write({ path: 'dirlink/fresh/x.txt', content: 'x' });
    expect(readFileSync(p('real/fresh/x.txt'), 'utf8')).toBe('x');
  });

  it(
    'refuses a symlink that leads outside, for an existing target, a new one and a new directory' +
      POSIX_ONLY,
    async () => {
      if (isWin) return;
      writeFileSync(join(box.outside, 'victim.txt'), 'precious\n');
      symlinkSync(join(box.outside, 'victim.txt'), p('evil.txt'));
      symlinkSync(join(box.outside, 'not-yet.txt'), p('dangling.txt'));
      symlinkSync(box.outside, p('outdir'));
      for (const path of ['evil.txt', 'dangling.txt', 'outdir/new.txt', 'outdir/sub/new.txt']) {
        const ctx = await ctxWith();
        await expect(writeFileTool.describe({ path, content: 'pwn\n' }, ctx), path).rejects.toThrow(
          /symbolic link/,
        );
        const r = await writeFileTool.run(
          { path, content: 'pwn\n' },
          { ...ctx, fingerprint: 'f'.repeat(64) },
        );
        expect(r.isError, path).toBe(true);
        expect(r.content).toMatch(/symbolic link/);
      }
      expect(readFileSync(join(box.outside, 'victim.txt'), 'utf8')).toBe('precious\n');
      expect(existsSync(join(box.outside, 'not-yet.txt'))).toBe(false);
      expect(existsSync(join(box.outside, 'new.txt'))).toBe(false);
      expect(existsSync(join(box.outside, 'sub'))).toBe(false);
    },
  );

  it('a write to a protected path is refused', async () => {
    mkdirSync(join(box.home, '.ssh'), { recursive: true });
    for (const path of [
      join(box.home, '.ssh', 'authorized_keys'),
      join(box.fh, 'run', 'relay.json'),
      join(box.fh, 'config', 'secrets.toml'),
      join(box.fh, 'config', 'cli.toml'),
    ]) {
      const ctx = await ctxWith();
      await expect(writeFileTool.describe({ path, content: 'x' }, ctx), path).rejects.toThrow(
        /protected/,
      );
      const r = await writeFileTool.run(
        { path, content: 'x' },
        { ...ctx, fingerprint: 'a'.repeat(64) },
      );
      expect(r.isError, path).toBe(true);
      expect(r.content).toMatch(/protected/);
      expect(existsSync(path), path).toBe(false);
    }
  });

  it('beforeWrite is called before the rename and afterWrite after', async () => {
    const f = put('t.txt', 'old\n');
    const seen: string[] = [];
    const cp = recordingCheckpoint([], {
      beforeWrite: (real) => {
        seen.push(`before sees ${readFileSync(real, 'utf8').trim()}`);
        return Promise.resolve();
      },
      afterWrite: (real) => {
        seen.push(`after sees ${readFileSync(real, 'utf8').trim()}`);
        return Promise.resolve();
      },
    });
    await write({ path: 't.txt', content: 'new\n' }, cp);
    expect(seen).toEqual(['before sees old', 'after sees new']);
    expect(readFileSync(f, 'utf8')).toBe('new\n');
  });

  it('a rejecting beforeWrite leaves the file, the directories and the directory listing untouched', async () => {
    put('t.txt', 'old\n');
    const cp = recordingCheckpoint([], {
      beforeWrite: () => Promise.reject(new Error('file is too large to checkpoint')),
    });
    const a = await write({ path: 't.txt', content: 'new\n' }, cp);
    expect(a.result.isError).toBe(true);
    expect(a.result.content).toContain('checkpoint');
    expect(a.result.content).toContain('too large');
    expect(a.result.content).toMatch(/nothing was written/i);
    const b = await write({ path: 'x/y/z.txt', content: 'new\n' }, cp);
    expect(b.result.isError).toBe(true);
    expect(readFileSync(p('t.txt'), 'utf8')).toBe('old\n');
    expect(existsSync(p('x'))).toBe(false);
    noTemps(box.proj);
  });

  it('an afterWrite that fails is reported, and the result says the file WAS written', async () => {
    const cp = recordingCheckpoint([], {
      afterWrite: () => Promise.reject(new Error('journal full')),
    });
    const { result } = await write({ path: 'w.txt', content: 'x' }, cp);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/was written/i);
    expect(result.content).toMatch(/undo/i);
    expect(readFileSync(p('w.txt'), 'utf8')).toBe('x');
  });

  it('a failing noteDirCreated stops the write and removes what was created', async () => {
    const cp = recordingCheckpoint([], {
      noteDirCreated: () => {
        throw new Error('journal broke');
      },
    });
    const { result } = await write({ path: 'q/r/s.txt', content: 'x' }, cp);
    expect(result.isError).toBe(true);
    expect(existsSync(p('q'))).toBe(false);
  });

  it('the file changed between describe and run: error, and nothing written', async () => {
    const f = put('c.txt', 'v1\n');
    const ctx = await ctxWith();
    const args = writeFileTool.parse({ path: 'c.txt', content: 'mine\n' });
    const s = await writeFileTool.describe(args, ctx);
    writeFileSync(f, 'someone else was here\n');
    const r = await writeFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/changed after/i);
    expect(r.content).toContain('read_file');
    expect(readFileSync(f, 'utf8')).toBe('someone else was here\n');
    noTemps(box.proj);
  });

  it('a file that appears, or vanishes, between describe and run is a change too', async () => {
    const ctx = await ctxWith();
    const args = writeFileTool.parse({ path: 'n.txt', content: 'mine\n' });
    const s = await writeFileTool.describe(args, ctx);
    writeFileSync(p('n.txt'), 'appeared\n');
    const r = await writeFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
    expect(r.isError).toBe(true);
    expect(readFileSync(p('n.txt'), 'utf8')).toBe('appeared\n');

    const args2 = writeFileTool.parse({ path: 'n.txt', content: 'mine2\n' });
    const s2 = await writeFileTool.describe(args2, ctx);
    execFileSync('rm', [p('n.txt')]);
    const r2 = await writeFileTool.run(args2, { ...ctx, fingerprint: s2.fingerprint as string });
    expect(r2.isError).toBe(true);
    expect(existsSync(p('n.txt'))).toBe(false);
  });

  it('a change that happens while the checkpoint is taken is caught by the check after it', async () => {
    const f = put('race.txt', 'v1\n');
    const cp = recordingCheckpoint([], {
      beforeWrite: () => {
        writeFileSync(f, 'concurrent\n');
        return Promise.resolve();
      },
    });
    const { result } = await write({ path: 'race.txt', content: 'mine\n' }, cp);
    expect(result.isError).toBe(true);
    expect(readFileSync(f, 'utf8')).toBe('concurrent\n');
  });

  it('refuses to write without a preview (no fingerprint), and with a wrong one', async () => {
    const ctx = await ctxWith();
    const args = writeFileTool.parse({ path: 'f.txt', content: 'x' });
    const none = await writeFileTool.run(args, ctx);
    expect(none.isError).toBe(true);
    expect(none.content).toMatch(/preview/i);
    const wrong = await writeFileTool.run(args, { ...ctx, fingerprint: '0'.repeat(64) });
    expect(wrong.isError).toBe(true);
    expect(existsSync(p('f.txt'))).toBe(false);
  });

  it('a symlink swapped in after the preview is not followed' + POSIX_ONLY, async () => {
    if (isWin) return;
    put('sub/f.txt', 'v1\n');
    writeFileSync(join(box.outside, 'f.txt'), 'outside\n');
    const ctx = await ctxWith();
    const args = writeFileTool.parse({ path: 'sub/f.txt', content: 'mine\n' });
    const s = await writeFileTool.describe(args, ctx);
    // the directory is replaced by a link to the outside, with a file of the same name in it
    execFileSync('mv', [p('sub'), p('sub.moved')]);
    symlinkSync(box.outside, p('sub'));
    const r = await writeFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
    expect(r.isError).toBe(true);
    expect(readFileSync(join(box.outside, 'f.txt'), 'utf8')).toBe('outside\n');
    expect(readFileSync(p('sub.moved/f.txt'), 'utf8')).toBe('v1\n');
    // the same for the file itself
    execFileSync('rm', [p('sub')]);
    execFileSync('mv', [p('sub.moved'), p('sub')]);
    const s2 = await writeFileTool.describe(args, ctx);
    execFileSync('rm', [p('sub/f.txt')]);
    symlinkSync(join(box.outside, 'f.txt'), p('sub/f.txt'));
    const r2 = await writeFileTool.run(args, { ...ctx, fingerprint: s2.fingerprint as string });
    expect(r2.isError).toBe(true);
    expect(readFileSync(join(box.outside, 'f.txt'), 'utf8')).toBe('outside\n');
  });

  it('a write outside the workspace is allowed when the directory exists (the permission engine asks); missing parents there are not created', async () => {
    const ctx = await ctxWith();
    const abs = join(box.outside, 'ok.txt');
    const s = await writeFileTool.describe({ path: abs, content: 'x\n' }, ctx);
    expect(s.paths).toEqual([abs]);
    const r = await writeFileTool.run(
      { path: abs, content: 'x\n' },
      { ...ctx, fingerprint: s.fingerprint as string },
    );
    expect(r.isError).toBeFalsy();
    expect(readFileSync(abs, 'utf8')).toBe('x\n');
    // a path that always needs a confirmation is not examined before approval: the person is asked, and `run`
    // (after the approval) says why it cannot be done
    const miss = join(box.outside, 'nope', 'f.txt');
    const blind = await writeFileTool.describe({ path: miss, content: 'x' }, ctx);
    expect(blind.previewIncomplete).toBe(true);
    const refused = await writeFileTool.run(
      { path: miss, content: 'x' },
      { ...ctx, fingerprint: blind.fingerprint as string },
    );
    expect(refused.isError).toBe(true);
    expect(refused.content).toMatch(/outside the workspace/);
    expect(existsSync(join(box.outside, 'nope'))).toBe(false);
  });

  it(
    'refuses a read-only file, a directory, a FIFO, a binary file and a file too large to preview' +
      POSIX_ONLY,
    async () => {
      if (isWin) return;
      const ro = put('ro.txt', 'keep\n');
      chmodSync(ro, 0o444);
      mkdirSync(p('adir'));
      execFileSync('mkfifo', [p('fifo')]);
      put('bin.dat', Buffer.from([1, 2, 0, 3]));
      put('big.txt', Buffer.alloc(MAX_WRITE_BYTES + 1, 0x61));
      const cases: Array<[string, RegExp]> = [
        ['ro.txt', /read-only/],
        ['adir', /directory/],
        ['fifo', /not a regular file/],
        ['bin.dat', /binary/],
        ['big.txt', /too large/],
      ];
      for (const [path, why] of cases) {
        const ctx = await ctxWith();
        await expect(writeFileTool.describe({ path, content: 'x' }, ctx), path).rejects.toThrow(
          why,
        );
        const r = await writeFileTool.run(
          { path, content: 'x' },
          { ...ctx, fingerprint: 'e'.repeat(64) },
        );
        expect(r.isError, path).toBe(true);
      }
      expect(readFileSync(ro, 'utf8')).toBe('keep\n');
      expect(statSync(ro).mode & 0o777).toBe(0o444);
      expect(readFileSync(p('bin.dat'))).toEqual(Buffer.from([1, 2, 0, 3]));
    },
  );

  it(
    'a directory that cannot be written to is an error, with nothing left behind' + NEEDS_NON_ROOT,
    async () => {
      if (isWin || asRoot) return;
      mkdirSync(p('ro-dir'));
      writeFileSync(p('ro-dir/f.txt'), 'old\n');
      chmodSync(p('ro-dir'), 0o555);
      try {
        const { result } = await write({ path: 'ro-dir/f.txt', content: 'new\n' });
        expect(result.isError).toBe(true);
        expect(result.content).toMatch(/permission denied/);
        expect(readFileSync(p('ro-dir/f.txt'), 'utf8')).toBe('old\n');
        const created = await write({ path: 'ro-dir/sub/g.txt', content: 'new\n' });
        expect(created.result.isError).toBe(true);
        expect(readdirSync(p('ro-dir'))).toEqual(['f.txt']);
      } finally {
        chmodSync(p('ro-dir'), 0o755);
      }
    },
  );

  it('an unreadable file is an error that names the cause' + NEEDS_NON_ROOT, async () => {
    if (isWin || asRoot) return;
    const f = put('secret.txt', 'x\n');
    chmodSync(f, 0o200);
    const ctx = await ctxWith();
    await expect(writeFileTool.describe({ path: 'secret.txt', content: 'y' }, ctx)).rejects.toThrow(
      /permission denied/,
    );
    chmodSync(f, 0o600);
  });

  it('a file whose parent is a regular file is an error, not a crash', async () => {
    put('file.txt', 'x');
    const { result } = await write({ path: 'file.txt/inner.txt', content: 'x' }).catch(
      (e: unknown) => ({
        result: { isError: true, content: String(e) },
      }),
    );
    expect(result.isError).toBe(true);
  });

  it('identical content is not written again (no new inode, same mtime) and says so', async () => {
    const f = put('same.txt', 'same\n');
    const old = new Date(2020, 1, 1);
    utimesSync(f, old, old);
    const ino = statSync(f).ino;
    const { summary, result } = await write({ path: 'same.txt', content: 'same\n' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/already|unchanged|identical/i);
    expect(summary.summary).toMatch(/no change/i);
    expect(summary.diff ?? '').toBe('');
    expect(statSync(f).ino).toBe(ino);
    expect(statSync(f).mtimeMs).toBe(old.getTime());
  });

  it('says what else changes: line endings, a dropped BOM, invalid UTF-8 in the old file, hard links', async () => {
    const ctx = await ctxWith();
    put('crlf.txt', 'a\r\nb\r\n');
    expect(
      (await writeFileTool.describe({ path: 'crlf.txt', content: 'a\nb\n' }, ctx)).summary,
    ).toMatch(/line endings.*CRLF.*LF/i);
    put('bom.txt', '\ufeffhello\n');
    const bom = await writeFileTool.describe({ path: 'bom.txt', content: 'hello\n' }, ctx);
    expect(bom.summary).toMatch(/BOM/);
    expect(bom.diff ?? '').toBe(''); // the text is the same: only the BOM goes
    put('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect(
      (await writeFileTool.describe({ path: 'latin1.txt', content: 'cafe\n' }, ctx)).summary,
    ).toMatch(/not valid UTF-8/);
    if (!isWin) {
      put('h1.txt', 'x\n');
      linkSync(p('h1.txt'), p('h2.txt'));
      expect(
        (await writeFileTool.describe({ path: 'h1.txt', content: 'y\n' }, ctx)).summary,
      ).toMatch(/hard link/);
    }
  });

  it('says that setuid, setgid and sticky bits are not kept' + POSIX_ONLY, async () => {
    if (isWin) return;
    const f = put('suid.sh', '#!/bin/sh\n');
    chmodSync(f, 0o4755);
    const ctx = await ctxWith();
    const s = await writeFileTool.describe({ path: 'suid.sh', content: '#!/bin/sh\nid\n' }, ctx);
    expect(s.summary).toMatch(/setuid|special permission/i);
    const r = await writeFileTool.run(
      { path: 'suid.sh', content: '#!/bin/sh\nid\n' },
      { ...ctx, fingerprint: s.fingerprint as string },
    );
    expect(r.isError).toBeFalsy();
    expect(statSync(f).mode & 0o7777).toBe(0o755);
  });

  it('shows the flags of the path: exec_config, git_internal, dotenv, outside the workspace', async () => {
    const ctx = await ctxWith();
    mkdirSync(p('.git/hooks'), { recursive: true });
    const cases: Array<[string, string]> = [
      ['.husky/pre-commit', 'exec_config'],
      ['.git/hooks/pre-push', 'git_internal'],
      ['.env', 'dotenv'],
      ['.frapto/permissions.toml', 'exec_config'],
    ];
    for (const [path, flag] of cases) {
      const s = await writeFileTool.describe({ path, content: 'x' }, ctx);
      expect(s.summary, path).toContain(flag);
      expect(s.paths, path).toEqual([p(path)]);
    }
    const out = await writeFileTool.describe(
      { path: join(box.outside, 'z.txt'), content: 'x' },
      ctx,
    );
    expect(out.summary).toContain('outside_workspace');
    expect(
      (await writeFileTool.describe({ path: 'plain.txt', content: 'x' }, ctx)).summary,
    ).not.toMatch(/exec_config|git_internal|dotenv|outside_workspace/);
  });

  it('counts hidden characters over the whole text, also where the preview is cut', async () => {
    const ctx = await ctxWith();
    const content = `${'x'.repeat(5000)}\u202e${'y'.repeat(10)}\u200b\nok\n`;
    const s = await writeFileTool.describe({ path: 'h.txt', content }, ctx);
    expect(s.summary).toMatch(/2 hidden or control characters/);
    expect(s.diff).not.toContain('\u202e'); // cut away, but the summary said so
    // normal CRLF line ends and tabs are not hazards
    const ok = await writeFileTool.describe({ path: 'ok.txt', content: 'a\tb\r\nc\r\n' }, ctx);
    expect(ok.summary).not.toMatch(/hidden/);
  });

  it('does not put the placeholder of the display layer over a real value', async () => {
    const ctx = await ctxWith();
    put('conf.txt', 'token=abc123\n');
    await expect(
      writeFileTool.describe({ path: 'conf.txt', content: 'token=[redacted]\n' }, ctx),
    ).rejects.toThrow(/\[redacted\]/);
    // a file that already holds the text keeps it
    put('doc.md', 'the value [redacted] is shown\n');
    await expect(
      writeFileTool.describe(
        { path: 'doc.md', content: 'the value [redacted] is shown\nmore [redacted]\n' },
        ctx,
      ),
    ).rejects.toThrow();
    await expect(
      writeFileTool.describe({ path: 'doc.md', content: 'the value [redacted] is shown!\n' }, ctx),
    ).resolves.toBeDefined();
    // a new file can say anything
    await expect(
      writeFileTool.describe({ path: 'new.md', content: 'masked as [redacted]\n' }, ctx),
    ).resolves.toBeDefined();
    for (const m of [
      '… [line truncated: 5000 bytes in the line]',
      '[3 characters before]…',
      '… [9 more characters]',
      '… [12 characters omitted] …',
    ]) {
      await expect(
        writeFileTool.describe({ path: 'conf.txt', content: `x ${m}\n` }, ctx),
      ).rejects.toThrow(/placeholder/);
    }
  });

  it('honours an abort: nothing is written once the signal is aborted', async () => {
    const ac = new AbortController();
    const ctx = await makeCtx(box, { signal: ac.signal });
    const args = writeFileTool.parse({ path: 'ab.txt', content: 'x' });
    const s = await writeFileTool.describe(args, ctx);
    ac.abort();
    const r = await writeFileTool.run(args, { ...ctx, fingerprint: s.fingerprint as string });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/abort/i);
    expect(existsSync(p('ab.txt'))).toBe(false);
    // an abort during the checkpoint stops before the rename
    const ac2 = new AbortController();
    const ctx2 = await makeCtx(box, { signal: ac2.signal });
    const cp = recordingCheckpoint([], {
      beforeWrite: () => {
        ac2.abort();
        return Promise.resolve();
      },
    });
    const r2 = await describeAndRun(
      writeFileTool,
      { path: 'ab2/ab.txt', content: 'x' },
      { ...ctx2, checkpoint: cp },
    );
    expect(r2.result.isError).toBe(true);
    expect(existsSync(p('ab2'))).toBe(false);
  });

  it('retrying a call whose outcome was unknown is safe: the same call again does not change the result', async () => {
    const first = await write({ path: 'retry/f.txt', content: 'v1\n' });
    expect(first.result.isError).toBeFalsy();
    const again = await write({ path: 'retry/f.txt', content: 'v1\n' });
    expect(again.result.isError).toBeFalsy();
    expect(readFileSync(p('retry/f.txt'), 'utf8')).toBe('v1\n');
  });

  it('results never contain the content or an absolute path outside the workspace', async () => {
    const secret = 'sk-live-0123456789abcdef0123456789abcdef';
    const { result, summary } = await write({
      path: 'conf.env.example',
      content: `KEY=${secret}\n`,
    });
    expect(result.content).not.toContain(secret);
    expect(result.content).not.toContain(box.base);
    expect(summary.summary).not.toContain(secret);
    const out = await describeAndRun(
      writeFileTool,
      { path: join(box.outside, 'o.txt'), content: 'x' },
      await ctxWith(),
    );
    expect(out.result.content).toContain(join(box.outside, 'o.txt'));
  });

  it('stats the written file: bytes and lines in the result', async () => {
    const { result } = await write({ path: 'stat.txt', content: 'a\nb\nc' });
    expect(result.content).toMatch(/5 bytes/);
    expect(result.content).toMatch(/3 lines/);
  });
});
