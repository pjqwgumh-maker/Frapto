// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
