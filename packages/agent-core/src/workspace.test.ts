// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveDirs } from '@frapto/relay-client';
import { Workspace, windowsPathProblem } from './workspace.js';
import type { PathVerdict, WorkspaceLike } from './types.js';

const isWin = process.platform === 'win32';
const WIN_SKIP = ' [POSIX only: symlinks need a privilege on Windows CI]';

/** One sandbox per test: base/{proj,proj-evil,outside,home,fh}. Everything is under a 0700 temp directory. */
interface Box {
  base: string;
  proj: string;
  evil: string;
  outside: string;
  home: string;
  fh: string;
}
let box: Box;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-ws-')));
  chmodSync(base, 0o700);
  const proj = join(base, 'proj');
  const evil = join(base, 'proj-evil');
  const outside = join(base, 'outside');
  const home = join(base, 'home');
  const fh = join(base, 'fh');
  for (const d of [proj, evil, outside, home, fh]) mkdirSync(d);
  box = { base, proj, evil, outside, home, fh };
});

afterEach(() => {
  rmSync(box.base, { recursive: true, force: true });
});

function dirsOf(b: Box = box) {
  return resolveDirs({ FRAPTO_HOME: b.fh }, process.platform, b.home);
}

async function open(extra: Partial<Parameters<typeof Workspace.open>[1]> = {}, root = box.proj) {
  return Workspace.open(root, { dirs: dirsOf(), home: box.home, ...extra });
}

function ok(v: PathVerdict) {
  if (!v.ok) throw new Error(`expected ok, got ${v.reason}: ${v.message}`);
  return v;
}
function denied(v: PathVerdict, reason: 'protected' | 'invalid') {
  if (v.ok) throw new Error(`expected ${reason}, got ok (${v.real})`);
  expect(v.reason).toBe(reason);
  return v;
}

describe('Workspace.open', () => {
  it('uses the real path of the root, also when the root is given as a symlink', async () => {
    if (isWin) return;
    const link = join(box.base, 'proj-link');
    symlinkSync(box.proj, link);
    const ws = await open({}, link);
    expect(ws.root).toBe(box.proj);
    const v = ok(await ws.resolve('a.txt', 'read'));
    expect(v.real).toBe(join(box.proj, 'a.txt'));
    expect(v.inside).toBe(true);
    expect(v.flags).toEqual([]);
    // the symlinked spelling of the root is the same place
    const v2 = ok(await ws.resolve(join(link, 'a.txt'), 'read'));
    expect(v2.inside).toBe(true);
    expect(v2.real).toBe(join(box.proj, 'a.txt'));
  });

  it('refuses a root that does not exist, is a file, or whose home is not absolute', async () => {
    await expect(open({}, join(box.base, 'nope'))).rejects.toThrow(/workspace root/);
    writeFileSync(join(box.base, 'file'), 'x');
    await expect(open({}, join(box.base, 'file'))).rejects.toThrow(/not a directory/);
    await expect(
      Workspace.open(box.proj, { dirs: dirsOf(), home: 'relative/home' }),
    ).rejects.toThrow(/home/);
  });
});

describe('Workspace as the loop sees it', () => {
  it('satisfies WorkspaceLike, and many concurrent resolves agree with one at a time', async () => {
    const ws = await open();
    const like: WorkspaceLike = ws;
    const inputs = Array.from({ length: 60 }, (_, i) =>
      i % 3 === 0
        ? `f${i}.txt`
        : i % 3 === 1
          ? `../outside/f${i}`
          : join(box.home, '.ssh', `k${i}`),
    );
    const together = await Promise.all(inputs.map((p) => like.resolve(p, 'write')));
    for (const [i, p] of inputs.entries())
      expect(together[i]).toEqual(await like.resolve(p, 'write'));
    expect(together.filter((v) => !v.ok)).toHaveLength(20);
    expect(like.root).toBe(box.proj);
  });
});

describe('Workspace.resolve: lexical rules', () => {
  it('a relative path inside the root is inside with no flags', async () => {
    const ws = await open();
    mkdirSync(join(box.proj, 'src'));
    writeFileSync(join(box.proj, 'src', 'a.ts'), 'x');
    const v = ok(await ws.resolve('src/a.ts', 'read'));
    expect(v).toEqual({
      ok: true,
      input: 'src/a.ts',
      abs: join(box.proj, 'src', 'a.ts'),
      real: join(box.proj, 'src', 'a.ts'),
      inside: true,
      flags: [],
    });
    const root = ok(await ws.resolve('.', 'read'));
    expect(root.real).toBe(box.proj);
    expect(root.inside).toBe(true);
  });

  it('.. that stays inside is fine; .. that leaves is outside_workspace', async () => {
    const ws = await open();
    mkdirSync(join(box.proj, 'a'));
    const inner = ok(await ws.resolve('a/../b.txt', 'write'));
    expect(inner.inside).toBe(true);
    expect(inner.real).toBe(join(box.proj, 'b.txt'));
    const out = ok(await ws.resolve('../outside/s.txt', 'read'));
    expect(out.inside).toBe(false);
    expect(out.flags).toEqual(['outside_workspace']);
    expect(out.real).toBe(join(box.outside, 's.txt'));
    const deep = ok(await ws.resolve('a/../../../../../../etc/hosts', 'read'));
    expect(deep.inside).toBe(false);
    expect(deep.flags).toContain('outside_workspace');
  });

  it('.. through a directory that does not exist yet cannot be used to hide a path', async () => {
    const ws = await open();
    const v = ok(await ws.resolve('missing/../../outside/s.txt', 'write'));
    expect(v.inside).toBe(false);
    expect(v.real).toBe(join(box.outside, 's.txt'));
    const v2 = ok(await ws.resolve('missing/../kept.txt', 'write'));
    expect(v2.inside).toBe(true);
    expect(v2.real).toBe(join(box.proj, 'kept.txt'));
  });

  it('an absolute path outside is outside_workspace; one inside is inside', async () => {
    const ws = await open();
    const out = ok(await ws.resolve(join(box.outside, 'x'), 'read'));
    expect(out.inside).toBe(false);
    expect(out.flags).toEqual(['outside_workspace']);
    const inn = ok(await ws.resolve(join(box.proj, 'x'), 'read'));
    expect(inn.inside).toBe(true);
    expect(inn.flags).toEqual([]);
  });

  it('a sibling directory sharing a name prefix is outside (root /a/proj vs /a/proj-evil)', async () => {
    const ws = await open();
    const v = ok(await ws.resolve(join(box.evil, 'x'), 'write'));
    expect(v.inside).toBe(false);
    expect(v.flags).toEqual(['outside_workspace']);
    const v2 = ok(await ws.resolve('../proj-evil/x', 'write'));
    expect(v2.inside).toBe(false);
    const v3 = ok(await ws.resolve(box.evil, 'read'));
    expect(v3.inside).toBe(false);
  });

  it('does not expand ~ or environment variables, and treats backslash as a name character on POSIX', async () => {
    const ws = await open();
    for (const p of ['~/x', '~', '$HOME/x', '${HOME}/x', '%USERPROFILE%/x', '$(pwd)/x']) {
      const v = ok(await ws.resolve(p, 'write'));
      expect(v.inside).toBe(true);
      expect(v.real.startsWith(box.proj + sep)).toBe(true);
    }
    expect(ok(await ws.resolve('~/x', 'write')).real).toBe(join(box.proj, '~', 'x'));
    if (!isWin) {
      const v = ok(await ws.resolve('..\\..\\outside\\s.txt', 'read'));
      expect(v.inside).toBe(true);
      expect(v.real).toBe(join(box.proj, '..\\..\\outside\\s.txt'));
    }
  });

  it('rejects NUL bytes, control characters, lone surrogates, empty and over-long paths as invalid', async () => {
    const ws = await open();
    for (const p of [
      'a\0b',
      'a\nb',
      'a\rb',
      'a\x1bb',
      'a\x7fb',
      'a\x85b',
      'a\ud800b',
      '',
      'x'.repeat(5000),
    ]) {
      const v = denied(await ws.resolve(p, 'read'), 'invalid');
      expect(v.message.length).toBeGreaterThan(0);
      expect(v.message).not.toContain(box.base);
      expect(v.message).not.toContain('xxxxxxxx');
    }
    denied(await ws.resolve(undefined as unknown as string, 'read'), 'invalid');
    denied(await ws.resolve(42 as unknown as string, 'read'), 'invalid');
    // exactly 4,096 characters is not refused by the length rule (the file system may still say no); 4,097 is
    const edge = await ws.resolve(`${'d/'.repeat(2047)}dd`, 'read');
    if (!edge.ok) expect(edge.message).not.toMatch(/4,?096 characters/);
    expect(denied(await ws.resolve(`${'d/'.repeat(2047)}ddd`, 'read'), 'invalid').message).toMatch(
      /4,?096 characters/,
    );
  });

  it('a name longer than the file system allows is invalid, not a thrown error', async () => {
    const ws = await open();
    const v = denied(await ws.resolve('n'.repeat(300), 'write'), 'invalid');
    expect(v.message).toMatch(/too long/);
  });

  it('does not touch the disk: resolving a new path creates nothing', async () => {
    const ws = await open();
    const before = readdirSync(box.proj);
    ok(await ws.resolve('new/dir/file.txt', 'write'));
    expect(readdirSync(box.proj)).toEqual(before);
  });
});

describe('Workspace.resolve: symlinks', () => {
  it.skipIf(isWin)(
    `a symlink inside the root pointing outside is symlink_escape and outside_workspace${WIN_SKIP}`,
    async () => {
      writeFileSync(join(box.outside, 's.txt'), 'secret');
      symlinkSync(join(box.outside, 's.txt'), join(box.proj, 'link.txt'));
      const ws = await open();
      const v = ok(await ws.resolve('link.txt', 'read'));
      expect(v.inside).toBe(false);
      expect(v.flags).toEqual(['outside_workspace', 'symlink_escape']);
      expect(v.real).toBe(join(box.outside, 's.txt'));
      expect(v.abs).toBe(join(box.proj, 'link.txt'));
      // a write through it is no better
      const w = ok(await ws.resolve('link.txt', 'write'));
      expect(w.flags).toContain('symlink_escape');
    },
  );

  it.skipIf(isWin)(
    `a new file below a symlinked directory that points outside is flagged${WIN_SKIP}`,
    async () => {
      symlinkSync(box.outside, join(box.proj, 'dir'));
      const ws = await open();
      const v = ok(await ws.resolve('dir/new/deeper/file.txt', 'write'));
      expect(v.inside).toBe(false);
      expect(v.flags).toEqual(['outside_workspace', 'symlink_escape']);
      expect(v.real).toBe(join(box.outside, 'new', 'deeper', 'file.txt'));
    },
  );

  it.skipIf(isWin)(
    `a dangling symlink to a file that does not exist outside is flagged (create-through-link attack)${WIN_SKIP}`,
    async () => {
      symlinkSync(join(box.outside, 'not-there'), join(box.proj, 'dangling'));
      const ws = await open();
      const v = ok(await ws.resolve('dangling', 'write'));
      expect(v.inside).toBe(false);
      expect(v.flags).toEqual(['outside_workspace', 'symlink_escape']);
      expect(v.real).toBe(join(box.outside, 'not-there'));
    },
  );

  it.skipIf(isWin)(
    `a dangling relative symlink using .. is followed by the same rules${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.proj, 'sub'));
      symlinkSync('../../outside/new.txt', join(box.proj, 'sub', 'rel'));
      const ws = await open();
      const v = ok(await ws.resolve('sub/rel', 'write'));
      expect(v.real).toBe(join(box.outside, 'new.txt'));
      expect(v.flags).toContain('symlink_escape');
    },
  );

  it.skipIf(isWin)(
    `.. inside a symlink target is applied to the missing tail first and never skips an existing level${WIN_SKIP}`,
    async () => {
      // missing/.. cancels out; the second .. then leaves `proj`: outside/q, not proj/../../..
      symlinkSync('missing/../../outside/q', join(box.proj, 'odd'));
      symlinkSync('a/b/../../c/../kept', join(box.proj, 'odd2'));
      const ws = await open();
      const v = ok(await ws.resolve('odd', 'write'));
      expect(v.real).toBe(join(box.outside, 'q'));
      expect(v.flags).toEqual(['outside_workspace', 'symlink_escape']);
      const v2 = ok(await ws.resolve('odd2', 'write'));
      expect(v2.real).toBe(join(box.proj, 'kept'));
      expect(v2.inside).toBe(true);
    },
  );

  it.skipIf(isWin)(
    `a dangling symlink whose target is inside the root stays inside${WIN_SKIP}`,
    async () => {
      symlinkSync(join(box.proj, 'later.txt'), join(box.proj, 'to-later'));
      const ws = await open();
      const v = ok(await ws.resolve('to-later', 'write'));
      expect(v.inside).toBe(true);
      expect(v.flags).toEqual([]);
      expect(v.real).toBe(join(box.proj, 'later.txt'));
    },
  );

  it.skipIf(isWin)(
    `a symlink that stays inside is not a flag, and a symlinked directory chain resolves${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.proj, 'real'));
      writeFileSync(join(box.proj, 'real', 'f.txt'), 'x');
      symlinkSync('real', join(box.proj, 'l1'));
      symlinkSync('l1', join(box.proj, 'l2'));
      const ws = await open();
      const v = ok(await ws.resolve('l2/f.txt', 'read'));
      expect(v.inside).toBe(true);
      expect(v.flags).toEqual([]);
      expect(v.real).toBe(join(box.proj, 'real', 'f.txt'));
    },
  );

  it.skipIf(isWin)(`symlink loops are invalid, not a hang or a crash${WIN_SKIP}`, async () => {
    symlinkSync('b', join(box.proj, 'a'));
    symlinkSync('a', join(box.proj, 'b'));
    symlinkSync('self', join(box.proj, 'self'));
    mkdirSync(join(box.proj, 'd'));
    symlinkSync('.', join(box.proj, 'd', 'again'));
    const ws = await open();
    expect(denied(await ws.resolve('a', 'read'), 'invalid').message).toMatch(/symbolic link/);
    denied(await ws.resolve('b/x', 'write'), 'invalid');
    denied(await ws.resolve('self', 'write'), 'invalid');
    // a directory loop that is legal for a bounded number of hops is still fine
    const v = ok(await ws.resolve('d/again/again/again/f.txt', 'write'));
    expect(v.real).toBe(join(box.proj, 'd', 'f.txt'));
  });

  it.skipIf(isWin)(
    `a -> missing/../a loops in the walk (the kernel says ENOENT, not ELOOP) and the hop guard ends it${WIN_SKIP}`,
    async () => {
      symlinkSync('missing/../a', join(box.proj, 'a'));
      symlinkSync('missing/../c', join(box.proj, 'b'));
      const ws = await open();
      const t0 = Date.now();
      const v = denied(await ws.resolve('a', 'write'), 'invalid');
      expect(v.message).toMatch(/symbolic link/);
      expect(Date.now() - t0).toBeLessThan(2000);
      denied(await ws.resolve('a/child', 'write'), 'invalid');
      // a link that merely contains a missing/.. detour but ends somewhere is fine
      expect(ok(await ws.resolve('b', 'write')).real).toBe(join(box.proj, 'c'));
    },
  );

  it.skipIf(isWin)(`a chain of more than 40 symlinks is refused${WIN_SKIP}`, async () => {
    symlinkSync(join(box.proj, 'target.txt'), join(box.proj, 'l0'));
    for (let i = 1; i <= 45; i++) symlinkSync(`l${i - 1}`, join(box.proj, `l${i}`));
    const ws = await open();
    ok(await ws.resolve('l5', 'write'));
    denied(await ws.resolve('l45', 'write'), 'invalid');
  });

  it.skipIf(isWin)(
    `.. after a symlinked directory is collapsed on the path as written: lnk/../x is <root>/x${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.outside, 'deep'));
      symlinkSync(join(box.outside, 'deep'), join(box.proj, 'lnk'));
      const ws = await open();
      // deliberate (see the header of workspace.ts): the kernel would say outside/x, we say proj/x; the verdict and
      // the IO use the same `real`, so the difference cannot be turned into check-A-use-B
      const v = ok(await ws.resolve('lnk/../x', 'write'));
      expect(v.real).toBe(join(box.proj, 'x'));
      expect(v.inside).toBe(true);
    },
  );

  it.skipIf(isWin)(
    `a symlink to a protected file is protected, and so is one to a protected directory${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.home, '.ssh'));
      writeFileSync(join(box.home, '.ssh', 'id_rsa'), 'KEY');
      symlinkSync(join(box.home, '.ssh', 'id_rsa'), join(box.proj, 'innocent.txt'));
      symlinkSync(join(box.home, '.ssh'), join(box.proj, 'sshdir'));
      const ws = await open();
      for (const access of ['read', 'write'] as const) {
        denied(await ws.resolve('innocent.txt', access), 'protected');
        denied(await ws.resolve('sshdir/id_rsa', access), 'protected');
        denied(await ws.resolve('sshdir', access), 'protected');
      }
    },
  );

  it.skipIf(isWin)(
    `a protected directory that is itself a symlink is protected under both names${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.base, 'elsewhere'));
      writeFileSync(join(box.base, 'elsewhere', 'id_rsa'), 'KEY');
      symlinkSync(join(box.base, 'elsewhere'), join(box.home, '.ssh'));
      const ws = await open();
      denied(await ws.resolve(join(box.home, '.ssh', 'id_rsa'), 'read'), 'protected');
      denied(await ws.resolve(join(box.base, 'elsewhere', 'id_rsa'), 'read'), 'protected');
    },
  );

  it.skipIf(isWin)(`the workspace root may itself sit below a symlink${WIN_SKIP}`, async () => {
    symlinkSync(box.base, join(box.home, 'viabase'));
    const ws = await open({}, join(box.home, 'viabase', 'proj'));
    expect(ws.root).toBe(box.proj);
    expect(ok(await ws.resolve('x', 'write')).inside).toBe(true);
  });

  it.skipIf(isWin)(
    `a parent that is a file (ENOTDIR) is invalid rather than "new file"${WIN_SKIP}`,
    async () => {
      writeFileSync(join(box.proj, 'f'), 'x');
      const ws = await open();
      const v = denied(await ws.resolve('f/child', 'write'), 'invalid');
      expect(v.message).toMatch(/not a directory/);
    },
  );
});

describe('Workspace.resolve: special names', () => {
  it('.git/config and a path with a .git segment are git_internal; so is a .git file', async () => {
    const ws = await open();
    mkdirSync(join(box.proj, '.git'));
    for (const p of [
      '.git',
      '.git/config',
      '.git/hooks/pre-commit',
      'sub/.git/HEAD',
      'sub/.git',
      './x/../.git/config',
    ]) {
      const v = ok(await ws.resolve(p, 'write'));
      expect(v.flags, p).toEqual(['git_internal']);
      expect(v.inside).toBe(true);
    }
    expect(ok(await ws.resolve('.gitignore', 'write')).flags).toEqual([]);
    expect(ok(await ws.resolve('.github/ci.yml', 'write')).flags).toEqual([]);
    expect(ok(await ws.resolve('git/config', 'write')).flags).toEqual([]);
    expect(ok(await ws.resolve('a.git/config', 'write')).flags).toEqual(['exec_config']); // bare repository
  });

  it('.git is recognised whatever its case, and below an outside path too', async () => {
    const ws = await open();
    expect(ok(await ws.resolve('.GIT/config', 'write')).flags).toEqual(['git_internal']);
    const out = ok(await ws.resolve(join(box.outside, '.git', 'config'), 'read'));
    expect(out.flags).toEqual(['outside_workspace', 'git_internal']);
  });

  it.skipIf(isWin)(
    `a symlink to a path inside .git is git_internal by the real path${WIN_SKIP}`,
    async () => {
      mkdirSync(join(box.proj, '.git'));
      writeFileSync(join(box.proj, '.git', 'config'), '[core]');
      symlinkSync('.git/config', join(box.proj, 'harmless.txt'));
      const ws = await open();
      const v = ok(await ws.resolve('harmless.txt', 'write'));
      expect(v.flags).toEqual(['git_internal']);
    },
  );

  it('.env, .env.local and sub/.env are dotenv; .env.example, .env.sample and .env.template are not', async () => {
    const ws = await open();
    for (const p of ['.env', '.env.local', 'sub/.env', '.env.production', '.ENV', '.Env.Local']) {
      expect(ok(await ws.resolve(p, 'read')).flags, p).toEqual(['dotenv']);
    }
    for (const p of [
      '.env.example',
      '.env.sample',
      '.env.template',
      'environment',
      'my.env',
      'env',
    ]) {
      expect(ok(await ws.resolve(p, 'read')).flags, p).toEqual([]);
    }
    // .envrc is not dotenv (it is exec_config, see workspace.flags.test.ts)
    expect(ok(await ws.resolve('.envrc', 'read')).flags).toEqual(['exec_config']);
    // an .env that is only a directory name does not make its children dotenv files
    expect(ok(await ws.resolve('.env/readme.md', 'read')).flags).toEqual([]);
  });

  it.skipIf(isWin)(`a symlink to a .env file is dotenv${WIN_SKIP}`, async () => {
    writeFileSync(join(box.proj, '.env'), 'A=1');
    symlinkSync('.env', join(box.proj, 'notes.txt'));
    const ws = await open();
    expect(ok(await ws.resolve('notes.txt', 'read')).flags).toEqual(['dotenv']);
  });

  it('flags combine: an outside .env inside .git', async () => {
    const ws = await open();
    const v = ok(await ws.resolve(join(box.outside, '.git', '.env'), 'read'));
    expect(v.flags).toEqual(['outside_workspace', 'git_internal', 'dotenv']);
  });
});

describe('Workspace.resolve: protected paths', () => {
  const files = (b: Box) => ({
    'relay.json': join(b.fh, 'run', 'relay.json'),
    'relay.lock': join(b.fh, 'run', 'relay.lock'),
    'secrets.toml': join(b.fh, 'config', 'secrets.toml'),
    'cli.toml': join(b.fh, 'config', 'cli.toml'),
    'permissions.toml (user)': join(b.fh, 'config', 'permissions.toml'),
    'trusted-projects.json': join(b.fh, 'data', 'trusted-projects.json'),
    '.ssh/id_rsa': join(b.home, '.ssh', 'id_rsa'),
    '.ssh itself': join(b.home, '.ssh'),
    '.aws/credentials': join(b.home, '.aws', 'credentials'),
    '.gnupg/private-keys-v1.d/x': join(b.home, '.gnupg', 'private-keys-v1.d', 'x'),
    '.config/gcloud/credentials.db': join(b.home, '.config', 'gcloud', 'credentials.db'),
    '.docker/config.json': join(b.home, '.docker', 'config.json'),
    '.netrc': join(b.home, '.netrc'),
    '.git-credentials': join(b.home, '.git-credentials'),
    '.npmrc': join(b.home, '.npmrc'),
    '.pypirc': join(b.home, '.pypirc'),
    '.azure/accessTokens.json': join(b.home, '.azure', 'accessTokens.json'),
    '.pgpass': join(b.home, '.pgpass'),
    '.kube/config': join(b.home, '.kube', 'config'),
    '.config/gh/hosts.yml': join(b.home, '.config', 'gh', 'hosts.yml'),
    '.terraform.d/credentials.tfrc.json': join(b.home, '.terraform.d', 'credentials.tfrc.json'),
    '.cargo/credentials.toml': join(b.home, '.cargo', 'credentials.toml'),
    '.vault-token': join(b.home, '.vault-token'),
    '.config/rclone/rclone.conf': join(b.home, '.config', 'rclone', 'rclone.conf'),
    '.password-store/x.gpg': join(b.home, '.password-store', 'x.gpg'),
    '.gem/credentials': join(b.home, '.gem', 'credentials'),
  });

  it('relay.json, relay.lock, secrets.toml, cli.toml, ~/.ssh/id_rsa, ~/.aws/credentials, and the rest of the plan list are protected for read and for write (existing or not)', async () => {
    const ws = await open();
    for (const [name, p] of Object.entries(files(box))) {
      for (const access of ['read', 'write'] as const) {
        const v = denied(await ws.resolve(p, access), 'protected');
        expect(v.message, name).toMatch(/protected/i);
      }
    }
    // the same when the files exist
    mkdirSync(join(box.fh, 'run'), { recursive: true });
    writeFileSync(join(box.fh, 'run', 'relay.json'), '{}', { mode: 0o600 });
    denied(await ws.resolve(join(box.fh, 'run', 'relay.json'), 'read'), 'protected');
  });

  it('a path below a protected FILE is protected, not "invalid" (the protected check comes first)', async () => {
    writeFileSync(join(box.home, '.netrc'), 'machine x');
    const ws = await open();
    denied(await ws.resolve(join(box.home, '.netrc', 'child'), 'read'), 'protected');
    denied(await ws.resolve(join(box.home, '.netrc', 'a', 'b'), 'write'), 'protected');
  });

  it('locations moved by environment variables are protected too (XDG_CONFIG_HOME, GNUPGHOME, DOCKER_CONFIG, KUBECONFIG, AWS_*, CLOUDSDK_CONFIG)', async () => {
    const e = (n: string) => join(box.base, 'env', n);
    const ws = await open({
      env: {
        XDG_CONFIG_HOME: e('xdg'),
        GNUPGHOME: e('gnupg'),
        DOCKER_CONFIG: e('docker'),
        KUBECONFIG: `${e('kube1')}${delimiter}${e('kube2')}`,
        AWS_SHARED_CREDENTIALS_FILE: e('awscreds'),
        AWS_CONFIG_FILE: e('awsconf'),
        CLOUDSDK_CONFIG: e('gcloud'),
        NPM_CONFIG_USERCONFIG: e('npmrc'),
      },
    });
    for (const p of [
      e('xdg/gh/hosts.yml'),
      e('xdg/gcloud/credentials.db'),
      e('gnupg/pubring.kbx'),
      e('docker/config.json'),
      e('kube1'),
      e('kube2'),
      e('awscreds'),
      e('awsconf'),
      e('gcloud/x'),
      e('npmrc'),
    ]) {
      denied(await ws.resolve(p, 'read'), 'protected');
    }
    expect(ok(await ws.resolve(e('xdg/other/x'), 'read')).inside).toBe(false);
    expect(ok(await ws.resolve(e('docker/other'), 'read')).inside).toBe(false);
  });

  it('relative or empty values in those variables are ignored (they would protect cwd-relative paths)', async () => {
    const ws = await open({ env: { GNUPGHOME: 'rel/gnupg', KUBECONFIG: '', XDG_CONFIG_HOME: '' } });
    expect(ok(await ws.resolve('rel/gnupg/x', 'read')).inside).toBe(true);
  });

  it('other files in the same neighbourhood are not protected', async () => {
    const ws = await open();
    for (const p of [
      join(box.home, '.docker', 'other.json'),
      join(box.home, '.config', 'other', 'f'),
      join(box.home, '.sshx', 'f'),
      join(box.home, 'ssh', 'f'),
      join(box.home, 'netrc'),
      join(box.base, 'fh2', 'run', 'relay.json'),
    ]) {
      expect(ok(await ws.resolve(p, 'read')).inside).toBe(false);
    }
  });

  it('an extraProtected path is protected, relative entries are taken from the root and ~/ from home', async () => {
    const ws = await open({
      extraProtected: [join(box.outside, 'private'), 'vault', '~/.mytool/secret.key'],
    });
    denied(await ws.resolve(join(box.outside, 'private', 'x'), 'read'), 'protected');
    denied(await ws.resolve('vault/key', 'write'), 'protected');
    denied(await ws.resolve('./vault', 'read'), 'protected');
    denied(await ws.resolve(join(box.home, '.mytool', 'secret.key'), 'read'), 'protected');
    expect(ok(await ws.resolve(join(box.outside, 'public', 'x'), 'read')).inside).toBe(false);
    expect(ok(await ws.resolve('vault2/key', 'read')).inside).toBe(true);
  });

  it('is decided before and regardless of the symlink or .. route to it', async () => {
    const ws = await open();
    mkdirSync(join(box.home, '.ssh'));
    denied(await ws.resolve('../home/.ssh/id_rsa', 'read'), 'protected');
    denied(await ws.resolve('../home/./.ssh/../.ssh//id_rsa', 'read'), 'protected');
    denied(await ws.resolve('x/../../home/.ssh', 'read'), 'protected');
    denied(await ws.resolve(`${join(box.home, '.ssh')}${sep}`, 'read'), 'protected');
  });

  it('case and Unicode-normalisation variants of a protected path are protected (case-insensitive and normalising file systems)', async () => {
    const ws = await open({ extraProtected: [join(box.outside, 'caf\u00e9')] });
    denied(await ws.resolve(join(box.home, '.SSH', 'id_rsa'), 'read'), 'protected');
    denied(await ws.resolve(join(box.home, '.Aws', 'credentials'), 'read'), 'protected');
    denied(await ws.resolve(join(box.home, '.NETRC'), 'read'), 'protected');
    denied(await ws.resolve(join(box.fh, 'RUN', 'Relay.JSON'), 'read'), 'protected');
    denied(await ws.resolve(join(box.outside, 'cafe\u0301', 'x'), 'read'), 'protected');
    denied(await ws.resolve(join(box.outside, 'CAF\u00c9'), 'read'), 'protected');
  });

  it('the whole Frapto config, data and run directories are protected, also when FRAPTO_HOME is not used', async () => {
    const dirs = {
      config: join(box.base, 'cfg'),
      data: join(box.base, 'dat'),
      run: join(box.base, 'dat', 'run'),
    };
    const ws = await Workspace.open(box.proj, { dirs, home: box.home });
    denied(await ws.resolve(join(dirs.config, 'secrets.toml'), 'read'), 'protected');
    denied(await ws.resolve(join(dirs.run, 'relay.json'), 'write'), 'protected');
    denied(await ws.resolve(join(dirs.data, 'sessions', 'x.jsonl'), 'read'), 'protected');
    denied(await ws.resolve(dirs.config, 'read'), 'protected');
  });

  it.skipIf(isWin)('/proc, /dev and /sys are protected (environ, mem, device files)', async () => {
    const ws = await open();
    denied(await ws.resolve('/proc/self/environ', 'read'), 'protected');
    denied(await ws.resolve('/proc/1/mem', 'read'), 'protected');
    denied(await ws.resolve('/proc/self/fd/0', 'read'), 'protected');
    denied(await ws.resolve('/dev/zero', 'read'), 'protected');
    denied(await ws.resolve('/dev/tty', 'write'), 'protected');
    denied(await ws.resolve('/dev/stdin', 'read'), 'protected');
    denied(await ws.resolve('/dev/fd/3', 'read'), 'protected');
    denied(await ws.resolve('/dev/mem', 'read'), 'protected');
    denied(await ws.resolve('/sys/kernel/notes', 'read'), 'protected');
  });

  it.skipIf(isWin)(
    'protectedLocations lists where the Frapto files and the credentials are',
    async () => {
      const dirs = {
        config: join(box.base, 'cfg'),
        data: join(box.base, 'dat'),
        run: join(box.base, 'dat', 'run'),
      };
      const ws = await Workspace.open(box.proj, { dirs, home: box.home });
      const locs = ws.protectedLocations();
      expect(locs).toContain(dirs.config);
      expect(locs).toContain(dirs.run);
      expect(locs).toContain(join(box.home, '.ssh'));
      expect(locs).toContain('/proc');
      // /dev as a whole is not on the list (/dev/null is fine); the engine names the few device files itself
      expect(locs).not.toContain('/dev');
      expect(new Set(locs).size).toBe(locs.length);
    },
  );

  it('a protected root: when the workspace is HOME, ~/.ssh stays protected and the rest is inside', async () => {
    mkdirSync(join(box.home, '.ssh'));
    writeFileSync(join(box.home, '.ssh', 'id_rsa'), 'KEY');
    const ws = await open({}, box.home);
    denied(await ws.resolve('.ssh/id_rsa', 'read'), 'protected');
    denied(await ws.resolve('.aws/credentials', 'write'), 'protected');
    denied(await ws.resolve('.netrc', 'read'), 'protected');
    const v = ok(await ws.resolve('project/readme.md', 'read'));
    expect(v.inside).toBe(true);
  });

  it('when the workspace is the filesystem root nothing protected becomes reachable', async () => {
    if (isWin) return;
    const ws = await Workspace.open('/', { dirs: dirsOf(), home: box.home });
    expect(ws.root).toBe('/');
    expect(ok(await ws.resolve('/tmp', 'read')).inside).toBe(true);
    denied(await ws.resolve(join(box.home, '.ssh', 'id_rsa'), 'read'), 'protected');
    denied(await ws.resolve('proc/self/environ', 'read'), 'protected');
  });

  it.skipIf(isWin)(
    'refuses a workspace root at /dev, /proc or /sys or below them (except below /dev/shm)',
    async () => {
      for (const r of ['/dev', '/proc', '/proc/self', '/sys', '/dev/pts']) {
        if (!existsSync(r)) continue;
        await expect(open({}, r), r).rejects.toThrow(/system directory/);
      }
    },
  );

  it('a workspace the user placed below /dev (e.g. /dev/shm) is not locked out by the /dev rule', async (ctx) => {
    if (process.platform !== 'linux' || !existsSync('/dev/shm'))
      ctx.skip('no /dev/shm on this system');
    const shm = realpathSync(mkdtempSync('/dev/shm/frapto-ws-'));
    try {
      const ws = await open({}, shm);
      expect(ok(await ws.resolve('a.txt', 'write')).inside).toBe(true);
      denied(await ws.resolve('/dev/zero', 'read'), 'protected');
      denied(await ws.resolve('/proc/self/environ', 'read'), 'protected');
    } finally {
      rmSync(shm, { recursive: true, force: true });
    }
  });

  it('isProtectedPath answers for real paths, for tools that walk a tree', async () => {
    const ws = await open();
    expect(ws.isProtectedPath(join(box.home, '.ssh', 'id_rsa'))).toBe(true);
    expect(ws.isProtectedPath(join(box.fh, 'run'))).toBe(true);
    expect(ws.isProtectedPath(join(box.proj, 'a.txt'))).toBe(false);
  });

  it('extraHomes: the credential places of a second home (the account home when $HOME differs) are protected too', async () => {
    const other = join(box.base, 'passwd-home');
    mkdirSync(join(other, '.ssh'), { recursive: true });
    const plain = await open();
    expect(plain.isProtectedPath(join(other, '.ssh', 'id_rsa'))).toBe(false);
    const ws = await open({ extraHomes: [other] });
    expect(ws.isProtectedPath(join(other, '.ssh', 'id_rsa'))).toBe(true);
    expect(ws.isProtectedPath(join(other, '.aws', 'credentials'))).toBe(true);
    expect(ws.isProtectedPath(join(box.home, '.ssh', 'id_rsa'))).toBe(true);
    denied(await ws.resolve(join(other, '.ssh', 'id_rsa'), 'read'), 'protected');
    await expect(open({ extraHomes: ['relative/home'] })).rejects.toThrow(/home/);
  });

  it('error messages name a category, never the protected or outside absolute path, and never the input text for invalid input', async () => {
    const ws = await open();
    const v = denied(await ws.resolve(join(box.home, '.ssh', 'id_rsa'), 'read'), 'protected');
    expect(v.message).not.toContain(box.home);
    expect(v.message).not.toContain(box.base);
    expect(v.message).not.toContain('id_rsa');
    const v2 = denied(await ws.resolve(join(box.fh, 'run', 'relay.json'), 'read'), 'protected');
    expect(v2.message).not.toContain(box.fh);
    const secretish = 'sk-live-0123456789abcdef\0';
    const v3 = denied(await ws.resolve(secretish, 'read'), 'invalid');
    expect(v3.message).not.toContain('sk-live');
  });
});

describe('Workspace.resolve: hard links', () => {
  it.skipIf(isWin)(
    'a hard link to a protected file is protected, an unrelated hard link is not',
    async () => {
      mkdirSync(join(box.home, '.ssh'));
      writeFileSync(join(box.home, '.ssh', 'id_rsa'), 'KEY');
      linkSync(join(box.home, '.ssh', 'id_rsa'), join(box.proj, 'key-copy'));
      writeFileSync(join(box.proj, 'plain.txt'), 'x');
      linkSync(join(box.proj, 'plain.txt'), join(box.proj, 'plain-2.txt'));
      mkdirSync(join(box.fh, 'run'), { recursive: true });
      writeFileSync(join(box.fh, 'run', 'relay.json'), '{}');
      linkSync(join(box.fh, 'run', 'relay.json'), join(box.proj, 'rj.json'));
      const ws = await open();
      for (const access of ['read', 'write'] as const) {
        const v = denied(await ws.resolve('key-copy', access), 'protected');
        expect(v.message).toMatch(/hard link/);
        denied(await ws.resolve('rj.json', access), 'protected');
      }
      expect(ok(await ws.resolve('plain-2.txt', 'read')).inside).toBe(true);
      expect(ok(await ws.resolve('plain.txt', 'write')).flags).toEqual([]);
    },
  );
});

describe('Workspace.resolve: case-insensitive file systems', () => {
  it('(simulated) a path differing only in case is inside, and a sibling that only differs in case is not a bypass for the prefix rule', async () => {
    const proj = join(box.base, 'Proj');
    mkdirSync(proj);
    const ws = await open({ caseInsensitive: true }, proj);
    const same = ok(await ws.resolve(join(box.base, 'proj', 'x.txt'), 'write'));
    expect(same.inside).toBe(true);
    expect(same.flags).toEqual([]);
    const evil = ok(await ws.resolve(join(box.base, 'PROJ-evil', 'x'), 'write'));
    expect(evil.inside).toBe(false);
    const dotgit = ok(await ws.resolve('.GiT/config', 'write'));
    expect(dotgit.flags).toEqual(['git_internal']);
  });

  it('(simulated) on a case-sensitive file system the same spelling is a different, outside, directory', async () => {
    const proj = join(box.base, 'Proj');
    mkdirSync(proj);
    const ws = await open({ caseInsensitive: false }, proj);
    const v = ok(await ws.resolve(join(box.base, 'proj', 'x.txt'), 'write'));
    expect(v.inside).toBe(false);
  });

  it('a path differing only in case resolves to the same real path (real case-insensitive FS only)', async (ctx) => {
    const probe = join(box.base, 'CaseProbe');
    mkdirSync(probe);
    let ci = false;
    try {
      ci = realpathSync(join(box.base, 'caseprobe')) === probe;
    } catch {
      ci = false;
    }
    if (!ci) ctx.skip('this file system is case-sensitive, so there is no case alias to test');
    writeFileSync(join(probe, 'File.txt'), 'x');
    const ws = await open({}, probe);
    const a = ok(await ws.resolve('File.txt', 'read'));
    const b = ok(await ws.resolve('file.TXT', 'read'));
    expect(b.real).toBe(a.real);
    expect(b.inside).toBe(true);
    const c = ok(await ws.resolve(join(box.base, 'CASEPROBE', 'File.txt'), 'read'));
    expect(c.inside).toBe(true);
  });
});

describe('windowsPathProblem (Windows rules, checked as text so they run everywhere; Windows itself is UNVERIFIED)', () => {
  it('refuses device paths, UNC paths, drive-relative paths, streams, reserved names, trailing dots and spaces', () => {
    for (const p of [
      '\\\\?\\C:\\x',
      '\\\\.\\PhysicalDrive0',
      '//?/C:/x',
      '//./pipe/x',
      '\\\\server\\share\\f',
      '//server/share/f',
      'C:x',
      'a\\b:stream',
      'file.txt::$DATA',
      'a<b',
      'a>b',
      'a"b',
      'a|b',
      'a?b',
      'a*b',
      'CON',
      'con.txt',
      'sub\\NUL',
      'sub/aux.log',
      'COM1',
      'LPT9.txt',
      'name.',
      'name ',
      'dir.\\x',
      'dir \\x',
      '.git.',
      '.env ',
    ]) {
      expect(windowsPathProblem(p), JSON.stringify(p)).toEqual(expect.any(String));
    }
  });

  it('accepts ordinary paths, drive-absolute paths and dot segments', () => {
    for (const p of [
      'src\\a.ts',
      'src/a.ts',
      'C:\\work\\proj\\a.ts',
      'c:/work/proj',
      '.\\a',
      '..\\a',
      'a\\..\\b',
      '.env',
      '.git\\config',
      'console.txt',
      'nul2',
      'COM10',
      'LPT0',
    ]) {
      expect(windowsPathProblem(p), JSON.stringify(p)).toBeNull();
    }
  });

  it('Workspace applies the rules when it runs for win32 (text-level, nothing is touched on disk)', async () => {
    const ws = await open({ platform: 'win32' });
    denied(await ws.resolve('CON', 'write'), 'invalid');
    denied(await ws.resolve('\\\\?\\C:\\Windows', 'read'), 'invalid');
    denied(await ws.resolve('x.', 'write'), 'invalid');
    const posix = await open({ platform: 'linux' });
    expect(ok(await posix.resolve('CON', 'write')).inside).toBe(true);
  });
});

describe('special files are not for the resolver to open, but the openers refuse them', () => {
  it.skipIf(isWin)(
    'a FIFO inside the workspace resolves (it is a path) and openRegularRead refuses it without blocking',
    async () => {
      const { openRegularRead, NotRegularFileError } = await import('./tools/fsutil.js');
      const fifo = join(box.proj, 'pipe');
      execFileSync('mkfifo', [fifo]);
      const ws = await open();
      const v = ok(await ws.resolve('pipe', 'read'));
      expect(v.inside).toBe(true);
      await expect(openRegularRead(v.real)).rejects.toBeInstanceOf(NotRegularFileError);
    },
  );
});
