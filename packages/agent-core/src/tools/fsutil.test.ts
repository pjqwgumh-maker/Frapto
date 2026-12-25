// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NotRegularFileError,
  PathChangedError,
  atomicWrite,
  describeFsError,
  identityOf,
  isFraptoTempName,
  sweepStaleTemps,
  isProbablyBinary,
  openRegularRead,
  sha256,
} from './fsutil.js';

const isWin = process.platform === 'win32';
const POSIX_ONLY = ' (skipped on Windows: POSIX modes and symlinks)';

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-fsu-')));
  chmodSync(dir, 0o700);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const mode = (p: string) => statSync(p).mode & 0o7777;

describe('atomicWrite', () => {
  it('creates a new file with the data and the default mode, creating no temp file', async () => {
    const p = join(dir, 'new.txt');
    await atomicWrite(p, 'hello');
    expect(readFileSync(p, 'utf8')).toBe('hello');
    if (!isWin) expect(mode(p)).toBe(0o644);
    expect(readdirSync(dir)).toEqual(['new.txt']);
  });

  it('writes bytes as they are', async () => {
    const p = join(dir, 'b.bin');
    const bytes = new Uint8Array([0, 255, 1, 2, 0]);
    await atomicWrite(p, bytes);
    expect([...readFileSync(p)]).toEqual([...bytes]);
  });

  it.skipIf(isWin)(`keeps the mode of an existing file${POSIX_ONLY}`, async () => {
    for (const m of [0o755, 0o600, 0o640]) {
      const p = join(dir, `f-${m.toString(8)}`);
      writeFileSync(p, 'old');
      chmodSync(p, m);
      await atomicWrite(p, 'new');
      expect(readFileSync(p, 'utf8')).toBe('new');
      expect(mode(p)).toBe(m);
    }
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(isWin)(
    `an explicit mode wins, and never sets setuid/setgid/sticky${POSIX_ONLY}`,
    async () => {
      const p = join(dir, 'm');
      await atomicWrite(p, 'x', 0o600);
      expect(mode(p)).toBe(0o600);
      writeFileSync(join(dir, 'e'), 'old');
      chmodSync(join(dir, 'e'), 0o644);
      await atomicWrite(join(dir, 'e'), 'x', 0o755);
      expect(mode(join(dir, 'e'))).toBe(0o755);
      await atomicWrite(join(dir, 's'), 'x', 0o4777);
      expect(mode(join(dir, 's'))).toBe(0o777);
    },
  );

  it('the temporary file is not visible under its final name and is in the same directory', async () => {
    mkdirSync(join(dir, 'sub'));
    const p = join(dir, 'sub', 'x.txt');
    // a long target name must not make the temp name too long
    const long = join(dir, 'sub', `${'n'.repeat(250)}.txt`);
    await atomicWrite(long, 'ok');
    await atomicWrite(p, 'ok');
    expect(readdirSync(join(dir, 'sub')).sort()).toEqual(
      [`${'n'.repeat(250)}.txt`, 'x.txt'].sort(),
    );
  });

  it('leaves no temp file after a failure while writing, and leaves the original untouched', async () => {
    const p = join(dir, 'keep.txt');
    writeFileSync(p, 'original');
    await expect(atomicWrite(p, 12345 as unknown as string)).rejects.toThrow();
    expect(readFileSync(p, 'utf8')).toBe('original');
    expect(readdirSync(dir)).toEqual(['keep.txt']);
    await expect(
      atomicWrite(join(dir, 'new.txt'), { not: 'data' } as unknown as string),
    ).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(['keep.txt']);
  });

  it('removes the temp file when the failure happens AFTER it was created', async () => {
    const p = join(dir, 'late.txt');
    writeFileSync(p, 'original');
    // passes the type check, then fails inside writeFile once the temp file exists
    const hostile = new Proxy(new Uint8Array(8), {});
    await expect(atomicWrite(p, hostile)).rejects.toThrow();
    expect(readFileSync(p, 'utf8')).toBe('original');
    expect(readdirSync(dir)).toEqual(['late.txt']);
  });

  it.skipIf(isWin)(
    `new files follow the umask (0666 & ~umask); an existing file keeps its mode${POSIX_ONLY}`,
    async () => {
      await atomicWrite(join(dir, 'a'), 'x', undefined, { umask: 0o077 });
      expect(mode(join(dir, 'a'))).toBe(0o600);
      await atomicWrite(join(dir, 'b'), 'x', undefined, { umask: 0o022 });
      expect(mode(join(dir, 'b'))).toBe(0o644);
      await atomicWrite(join(dir, 'c'), 'x', undefined, { umask: 0o002 });
      expect(mode(join(dir, 'c'))).toBe(0o664);
      writeFileSync(join(dir, 'd'), 'old');
      chmodSync(join(dir, 'd'), 0o640);
      await atomicWrite(join(dir, 'd'), 'new', undefined, { umask: 0o077 });
      expect(mode(join(dir, 'd'))).toBe(0o640);
      // an explicit mode is not filtered by the umask (callers ask for exactly 0600 for secrets)
      await atomicWrite(join(dir, 'e'), 'x', 0o640, { umask: 0o077 });
      expect(mode(join(dir, 'e'))).toBe(0o640);
    },
  );

  it.skipIf(isWin)(
    `writing to the real path of a symlink's target updates the target and leaves the link${POSIX_ONLY}`,
    async () => {
      writeFileSync(join(dir, 'target.txt'), 'old');
      symlinkSync(join(dir, 'target.txt'), join(dir, 'link.txt'));
      await atomicWrite(realpathSync(join(dir, 'link.txt')), 'new');
      expect(readFileSync(join(dir, 'target.txt'), 'utf8')).toBe('new');
      expect(lstatSync(join(dir, 'link.txt')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(dir, 'link.txt'), 'utf8')).toBe('new');
    },
  );

  it('fails without a temp file when the parent directory does not exist', async () => {
    await expect(atomicWrite(join(dir, 'nope', 'x'), 'x')).rejects.toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a target that is a directory, and relative or NUL-bearing paths', async () => {
    mkdirSync(join(dir, 'd'));
    await expect(atomicWrite(join(dir, 'd'), 'x')).rejects.toThrow(/regular file/);
    await expect(atomicWrite('relative.txt', 'x')).rejects.toThrow(/absolute/);
    await expect(atomicWrite(`${dir}/a\0b`, 'x')).rejects.toThrow(/NUL/);
    expect(readdirSync(dir)).toEqual(['d']);
  });

  it.skipIf(isWin)(
    `refuses to replace a symlink that appeared after the path was checked${POSIX_ONLY}`,
    async () => {
      const outside = join(dir, 'outside.txt');
      writeFileSync(outside, 'safe');
      symlinkSync(outside, join(dir, 'link'));
      await expect(atomicWrite(join(dir, 'link'), 'evil')).rejects.toThrow(/symbolic link/);
      expect(readFileSync(outside, 'utf8')).toBe('safe');
      expect(readdirSync(dir).sort()).toEqual(['link', 'outside.txt']);
    },
  );

  it.skipIf(isWin)(
    `refuses when the directory it was handed is reached through a symlink (the path was not a real path)${POSIX_ONLY}`,
    async () => {
      mkdirSync(join(dir, 'real'));
      symlinkSync(join(dir, 'real'), join(dir, 'alias'));
      await expect(atomicWrite(join(dir, 'alias', 'f.txt'), 'x')).rejects.toBeInstanceOf(
        PathChangedError,
      );
      expect(readdirSync(join(dir, 'real'))).toEqual([]);
    },
  );

  it.skipIf(isWin)(`breaks a hard link instead of writing through it${POSIX_ONLY}`, async () => {
    const a = join(dir, 'a.txt');
    const b = join(dir, 'b.txt');
    writeFileSync(a, 'shared');
    linkSync(a, b);
    await atomicWrite(a, 'changed');
    expect(readFileSync(a, 'utf8')).toBe('changed');
    expect(readFileSync(b, 'utf8')).toBe('shared');
  });
});

describe('errors carry a code and a fixed sentence, never the absolute path', () => {
  it('ENOENT from the opener and from atomicWrite', async () => {
    const secretDir = join(dir, 'private-dir-name');
    for (const run of [
      () => openRegularRead(join(secretDir, 'f')),
      () => atomicWrite(join(secretDir, 'f'), 'x'),
    ]) {
      const e = await run().then(
        () => undefined,
        (err: unknown) => err as Error & { code?: string },
      );
      expect(e).toBeDefined();
      expect(e?.code).toBe('ENOENT');
      expect(e?.message).not.toContain('private-dir-name');
      expect(e?.message).not.toContain(dir);
      expect(e?.message).toBe(describeFsError(e));
    }
  });

  it('describeFsError turns codes into fixed sentences and unknown input into a generic one', () => {
    expect(describeFsError({ code: 'ENOENT' })).toMatch(/does not exist/);
    expect(describeFsError({ code: 'EACCES' })).toMatch(/permission denied/);
    expect(describeFsError({ code: 'EISDIR' })).toMatch(/directory/);
    expect(describeFsError({ code: 'ELOOP' })).toMatch(/symbolic link/);
    expect(describeFsError({ code: 'EWEIRD', message: "no such file '/x/y'" })).toBe(
      'file system error (EWEIRD)',
    );
    expect(describeFsError(new Error("something '/abs/path'"))).toBe('file system error');
    expect(describeFsError('str')).toBe('file system error');
  });

  it('our own errors (not regular file, path changed) carry no path either', async () => {
    const e = await openRegularRead(dir).catch((x: unknown) => x as Error);
    expect(e).toBeInstanceOf(NotRegularFileError);
    expect((e as Error).message).not.toContain(dir);
  });
});

// A directory that cannot be entered or written to. Root ignores permissions, so these run for any other user
// (GitHub's runners, or `setpriv --reuid=65534 ...` locally) and print their skip reason as root.
describe('permission errors (non-root only)', () => {
  const asRoot = process.getuid?.() === 0 || isWin;
  it.skipIf(asRoot)('EACCES on a directory is reported without the path', async () => {
    mkdirSync(join(dir, 'locked'));
    writeFileSync(join(dir, 'locked', 'f'), 'x');
    chmodSync(join(dir, 'locked'), 0o000);
    try {
      const e = (await openRegularRead(join(dir, 'locked', 'f')).then(
        () => new Error('no error'),
        (x: unknown) => x,
      )) as Error & { code?: string };
      expect(e.code).toBe('EACCES');
      expect(e.message).not.toContain(dir);
      const w = (await atomicWrite(join(dir, 'locked', 'g'), 'x').then(
        () => new Error('no error'),
        (x: unknown) => x,
      )) as Error & { code?: string };
      expect(w.code).toBe('EACCES');
      expect(w.message).not.toContain(dir);
    } finally {
      chmodSync(join(dir, 'locked'), 0o700);
    }
  });
  it.skipIf(asRoot)(
    'a file in a non-writable directory cannot be replaced, and no temp file is left',
    async () => {
      mkdirSync(join(dir, 'ro'));
      writeFileSync(join(dir, 'ro', 'f'), 'old');
      chmodSync(join(dir, 'ro'), 0o500);
      try {
        await expect(atomicWrite(join(dir, 'ro', 'f'), 'new')).rejects.toMatchObject({
          code: 'EACCES',
        });
        expect(readFileSync(join(dir, 'ro', 'f'), 'utf8')).toBe('old');
        expect(readdirSync(join(dir, 'ro'))).toEqual(['f']);
      } finally {
        chmodSync(join(dir, 'ro'), 0o700);
      }
    },
  );
  it.runIf(asRoot)(
    'is skipped for root: permission bits do not bind uid 0 (the suite also runs as a normal user in CI)',
    () => {
      expect(asRoot).toBe(true);
    },
  );
});

describe('sha256 and isProbablyBinary', () => {
  it('sha256 matches the known vectors for strings and bytes', () => {
    expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256(new TextEncoder().encode('abc'))).toBe(sha256('abc'));
  });

  it('a NUL in the first 8 KiB means binary; later NULs, text and empty input do not', () => {
    expect(isProbablyBinary(new Uint8Array([104, 0, 105]))).toBe(true);
    expect(isProbablyBinary(new Uint8Array(0))).toBe(false);
    expect(isProbablyBinary(new TextEncoder().encode('plain text\nwith lines\n'))).toBe(false);
    expect(isProbablyBinary(new TextEncoder().encode('日本語のテキスト'))).toBe(false);
    const edge = new Uint8Array(8192 + 10).fill(65);
    edge[8191] = 0;
    expect(isProbablyBinary(edge)).toBe(true);
    const late = new Uint8Array(8192 + 10).fill(65);
    late[8192] = 0;
    expect(isProbablyBinary(late)).toBe(false);
  });
});

describe('openRegularRead', () => {
  it('opens a regular file and returns its handle and stat', async () => {
    const p = join(dir, 'r.txt');
    writeFileSync(p, 'content');
    const { handle, stat } = await openRegularRead(p);
    try {
      expect(stat.size).toBe(7);
      expect(await handle.readFile('utf8')).toBe('content');
    } finally {
      await handle.close();
    }
  });

  it('a missing file is the plain ENOENT error', async () => {
    await expect(openRegularRead(join(dir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a directory is not a regular file', async () => {
    await expect(openRegularRead(dir)).rejects.toBeInstanceOf(NotRegularFileError);
  });

  it.skipIf(isWin)(
    `a symlink is refused even when it points to a regular file${POSIX_ONLY}`,
    async () => {
      writeFileSync(join(dir, 't'), 'x');
      symlinkSync(join(dir, 't'), join(dir, 'l'));
      await expect(openRegularRead(join(dir, 'l'))).rejects.toBeInstanceOf(PathChangedError);
    },
  );

  it.skipIf(isWin)(
    `a FIFO is refused without blocking (nobody is writing to it)${POSIX_ONLY}`,
    async () => {
      const p = join(dir, 'fifo');
      execFileSync('mkfifo', [p]);
      await expect(openRegularRead(p)).rejects.toBeInstanceOf(NotRegularFileError);
    },
  );

  it.skipIf(isWin)(`a unix socket and a device are refused${POSIX_ONLY}`, async () => {
    const sock = join(dir, 's.sock');
    const server = createServer();
    await new Promise<void>((res) => server.listen(sock, res));
    try {
      await expect(openRegularRead(sock)).rejects.toBeInstanceOf(NotRegularFileError);
    } finally {
      await new Promise((res) => server.close(res));
    }
    await expect(openRegularRead('/dev/null')).rejects.toBeInstanceOf(NotRegularFileError);
  });

  it.skipIf(process.platform !== 'linux')(
    'detects an intermediate directory that is a symlink: the opened file is not where the path says (swap between check and use)',
    async () => {
      mkdirSync(join(dir, 'real'));
      writeFileSync(join(dir, 'real', 'f.txt'), 'x');
      symlinkSync(join(dir, 'real'), join(dir, 'swapped'));
      await expect(openRegularRead(join(dir, 'swapped', 'f.txt'))).rejects.toBeInstanceOf(
        PathChangedError,
      );
    },
  );
});

describe('atomicWrite: the target must still be what the caller saw', () => {
  const ident = (p: string) => identityOf(lstatSync(p, { bigint: true }));

  it('replaces a file that is unchanged', async () => {
    const p = join(dir, 'f.txt');
    writeFileSync(p, 'old');
    await atomicWrite(p, 'new', undefined, { expect: ident(p) });
    expect(readFileSync(p, 'utf8')).toBe('new');
    expect(readdirSync(dir)).toEqual(['f.txt']);
  });

  it('refuses when the file was rewritten after it was looked at, and leaves the other writer data', async () => {
    const p = join(dir, 'f.txt');
    writeFileSync(p, 'old');
    const seen = ident(p);
    await expect(
      atomicWrite(p, 'new', undefined, {
        expect: seen,
        beforeCommit: () => {
          writeFileSync(p, 'THEIRS!'); // same size class, same inode, a new mtime
        },
      }),
    ).rejects.toBeInstanceOf(PathChangedError);
    expect(readFileSync(p, 'utf8')).toBe('THEIRS!');
    expect(readdirSync(dir)).toEqual(['f.txt']);
  });

  it('refuses when the file was replaced by another inode', async () => {
    const p = join(dir, 'f.txt');
    writeFileSync(p, 'old');
    const seen = ident(p);
    await expect(
      atomicWrite(p, 'new', undefined, {
        expect: seen,
        beforeCommit: () => {
          rmSync(p);
          writeFileSync(p, 'old'); // the same bytes in a new file
        },
      }),
    ).rejects.toBeInstanceOf(PathChangedError);
    expect(readFileSync(p, 'utf8')).toBe('old');
  });

  it('refuses when the file vanished', async () => {
    const p = join(dir, 'f.txt');
    writeFileSync(p, 'old');
    await expect(
      atomicWrite(p, 'new', undefined, { expect: ident(p), beforeCommit: () => rmSync(p) }),
    ).rejects.toBeInstanceOf(PathChangedError);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('creates a file that is absent, and refuses when somebody created it first (EEXIST, not a replace)', async () => {
    const p = join(dir, 'c.txt');
    await atomicWrite(p, 'mine', undefined, { expect: 'absent' });
    expect(readFileSync(p, 'utf8')).toBe('mine');
    expect(readdirSync(dir)).toEqual(['c.txt']);
    const q = join(dir, 'd.txt');
    await expect(
      atomicWrite(q, 'mine', undefined, {
        expect: 'absent',
        beforeCommit: () => writeFileSync(q, 'THEIRS'),
      }),
    ).rejects.toThrow(/created by someone else/);
    expect(readFileSync(q, 'utf8')).toBe('THEIRS');
    expect(readdirSync(dir).sort()).toEqual(['c.txt', 'd.txt']);
  });

  it.skipIf(isWin)(
    'a created file gets the mode of a new file, an explicit mode is kept' + POSIX_ONLY,
    async () => {
      const p = join(dir, 'm.txt');
      await atomicWrite(p, 'x', 0o600, { expect: 'absent' });
      expect(mode(p)).toBe(0o600);
    },
  );

  it('without an expectation it replaces whatever is there, as before', async () => {
    const p = join(dir, 'f.txt');
    writeFileSync(p, 'old');
    await atomicWrite(p, 'new', undefined, { beforeCommit: () => writeFileSync(p, 'THEIRS') });
    expect(readFileSync(p, 'utf8')).toBe('new');
  });
});

describe('unfinished temp files', () => {
  it('knows its own names and nobody else', () => {
    expect(isFraptoTempName('.frapto-0123456789abcdef.tmp')).toBe(true);
    for (const n of [
      '.frapto-0123456789abcde.tmp',
      '.frapto-0123456789abcdeg.tmp',
      '.frapto-0123456789ABCDEF.tmp',
      'frapto-0123456789abcdef.tmp',
      '.frapto-0123456789abcdef.tmp.bak',
      'x.frapto-0123456789abcdef.tmp',
    ]) {
      expect(isFraptoTempName(n)).toBe(false);
    }
  });

  it('sweeps old ones of a directory, not fresh ones, not other files, not directories or links', async () => {
    const old = new Date(Date.now() - 3 * 3600_000);
    const mk = (n: string) => {
      const p = join(dir, n);
      writeFileSync(p, 'x');
      utimesSync(p, old, old);
      return p;
    };
    const stale = mk('.frapto-aaaaaaaaaaaaaaaa.tmp');
    const other = mk('.frapto-bbbbbbbbbbbbbbbb.txt');
    writeFileSync(join(dir, '.frapto-cccccccccccccccc.tmp'), 'fresh');
    mkdirSync(join(dir, '.frapto-dddddddddddddddd.tmp'));
    if (!isWin) symlinkSync(other, join(dir, '.frapto-eeeeeeeeeeeeeeee.tmp'));
    const n = await sweepStaleTemps(dir);
    expect(n).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(
      [
        '.frapto-bbbbbbbbbbbbbbbb.txt',
        '.frapto-cccccccccccccccc.tmp',
        '.frapto-dddddddddddddddd.tmp',
        ...(isWin ? [] : ['.frapto-eeeeeeeeeeeeeeee.tmp']),
      ].sort(),
    );
    expect(readdirSync(dir)).not.toContain(stale.split('/').pop());
  });

  it('never throws (a directory that is not there)', async () => {
    await expect(sweepStaleTemps(join(dir, 'nope'))).resolves.toBe(0);
  });
});
