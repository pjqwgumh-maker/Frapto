// SPDX-License-Identifier: Apache-2.0
//
// The pure parts of the sandbox core: profiles, argv generation (golden), refusal of over-wide profiles,
// detection (never "active" unless the self-test said so), and the self-test's own honesty (a fake wrapper that
// does not isolate anything must be reported as not working).

import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bwrapArgv,
  detectSandbox,
  protectOverlays,
  refuseProfile,
  seatbeltArgv,
  seatbeltProfile,
  selfTestChecks,
  type SandboxProfile,
} from './sandbox.js';

const profile = (over: Partial<SandboxProfile> = {}): SandboxProfile => ({
  root: '/work/proj',
  tmp: '/scratch/cmd1',
  writable: [],
  hide: [],
  protect: [],
  network: false,
  ...over,
});
const inner = { file: '/bin/sh', argv: ['-c', 'echo hi'], cwd: '/work/proj' };
const all = (): boolean => true;
const none = (): boolean => false;

describe('bwrapArgv', () => {
  it('builds the documented argument list in order', () => {
    const r = bwrapArgv(
      profile({
        writable: ['/cache/x'],
        hide: ['/home/u/.ssh'],
        protect: ['/work/proj/.git/hooks'],
      }),
      inner,
      all,
    );
    expect(r.file).toBe('bwrap');
    expect(r.argv).toEqual([
      '--cap-drop',
      'ALL',
      '--die-with-parent',
      '--new-session',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--unshare-net',
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--ro-bind',
      '/proc/sys',
      '/proc/sys',
      '--tmpfs',
      '/tmp',
      '--bind',
      '/scratch/cmd1',
      '/tmp',
      '--bind',
      '/work/proj',
      '/work/proj',
      '--bind',
      '/cache/x',
      '/cache/x',
      '--bind',
      '/work/proj/.git',
      '/work/proj/.git',
      '--ro-bind',
      '/work/proj/.git/hooks',
      '/work/proj/.git/hooks',
      '--tmpfs',
      '/home/u/.ssh',
      '--tmpfs',
      '/var/lib/docker',
      '--tmpfs',
      '/var/lib/containerd',
      '--tmpfs',
      '/run',
      '--chdir',
      '/work/proj',
      '--',
      '/bin/sh',
      '-c',
      'echo hi',
    ]);
  });

  it('the .git directory is a mount point (bound onto itself) so that it cannot be renamed, before its ro overlays', () => {
    const r = bwrapArgv(profile({ protect: ['/work/proj/.git/hooks'] }), inner, all).argv.join(' ');
    expect(r).toContain('--bind /work/proj/.git /work/proj/.git --ro-bind /work/proj/.git/hooks');
    const none = bwrapArgv(
      profile({ protect: ['/work/proj/.git/hooks'] }),
      inner,
      (p) => p !== '/work/proj/.git',
    );
    expect(none.argv.join(' ')).not.toContain('--bind /work/proj/.git ');
  });

  it('drops every capability first and makes /proc/sys read-only', () => {
    const a = bwrapArgv(profile(), inner, all).argv;
    expect(a.slice(0, 2)).toEqual(['--cap-drop', 'ALL']);
    expect(a.join(' ')).toContain('--proc /proc --ro-bind /proc/sys /proc/sys');
  });

  it('hide paths that do not exist are not mounted', () => {
    const r = bwrapArgv(
      profile({ hide: ['/home/u/.ssh', '/home/u/.aws'] }),
      inner,
      (p) => p === '/home/u/.aws',
    );
    expect(r.argv).not.toContain('/home/u/.ssh');
    const i = r.argv.indexOf('/home/u/.aws');
    expect(r.argv.slice(i - 1, i + 1)).toEqual(['--tmpfs', '/home/u/.aws']);
  });

  it('protected paths that exist are ro-bound after the root bind', () => {
    const r = bwrapArgv(
      profile({ protect: ['/work/proj/.git/hooks', '/work/proj/.envrc'] }),
      inner,
      all,
    );
    const rootBind = r.argv.findIndex((a, i) => a === '--bind' && r.argv[i + 1] === '/work/proj');
    const hooks = r.argv.indexOf('/work/proj/.git/hooks');
    const envrc = r.argv.indexOf('/work/proj/.envrc');
    expect(rootBind).toBeGreaterThan(0);
    expect(hooks).toBeGreaterThan(rootBind);
    expect(envrc).toBeGreaterThan(rootBind);
    expect(r.argv[hooks - 1]).toBe('--ro-bind');
    expect(r.argv[envrc - 1]).toBe('--ro-bind');
  });

  it('a protected path that does not exist is skipped', () => {
    const r = bwrapArgv(profile({ protect: ['/work/proj/.frapto'] }), inner, none);
    expect(r.argv).not.toContain('/work/proj/.frapto');
    expect(r.argv).not.toContain('/run'); // /run absent here too
  });

  it('/run is emptied and resolve is restored only with network on', () => {
    const off = bwrapArgv(profile({ network: false }), inner, all).argv.join(' ');
    expect(off).toContain('--tmpfs /run');
    expect(off).not.toContain('/run/systemd/resolve');
    const on = bwrapArgv(profile({ network: true }), inner, all).argv;
    const run = on.indexOf('/run');
    expect(on.slice(run - 1, run + 1)).toEqual(['--tmpfs', '/run']);
    expect(on.slice(run + 1, run + 4)).toEqual([
      '--ro-bind-try',
      '/run/systemd/resolve',
      '/run/systemd/resolve',
    ]);
  });

  it('network=false adds --unshare-net and network=true does not', () => {
    expect(bwrapArgv(profile({ network: false }), inner, all).argv).toContain('--unshare-net');
    expect(bwrapArgv(profile({ network: true }), inner, all).argv).not.toContain('--unshare-net');
  });

  it('writable paths are bound, and a writable path equal to / is refused', () => {
    const r = bwrapArgv(profile({ writable: ['/cache/x', '/cache/y'] }), inner, all).argv;
    expect(r.join(' ')).toContain('--bind /cache/x /cache/x --bind /cache/y /cache/y');
    expect(() => bwrapArgv(profile({ writable: ['/'] }), inner, all)).toThrow(/refus/i);
    expect(() => bwrapArgv(profile({ writable: ['relative/dir'] }), inner, all)).toThrow(/refus/i);
    expect(() => bwrapArgv(profile({ root: '/' }), inner, all)).toThrow(/refus/i);
  });

  it('a writable path that does not exist is named in the error instead of every command failing to start', () => {
    const missing = (p: string): boolean => p !== '/cache/gone';
    expect(() => bwrapArgv(profile({ writable: ['/cache/gone'] }), inner, missing)).toThrow(
      /writable path does not exist: \/cache\/gone/,
    );
  });

  it('keeps untrusted text out of option positions: the command stays after --', () => {
    const evil = { file: '/bin/sh', argv: ['--bind', '/', '/x', '-c', 'id'], cwd: '/work/proj' };
    const r = bwrapArgv(profile(), evil, all).argv;
    const dd = r.indexOf('--');
    expect(r.slice(dd + 1)).toEqual(['/bin/sh', '--bind', '/', '/x', '-c', 'id']);
    expect(r.indexOf('--bind', dd)).toBe(dd + 2);
  });
});

describe('protectOverlays', () => {
  it('lists the existing protected paths of the root, including every .env* file', () => {
    const present = new Set([
      '/w/.git/hooks',
      '/w/.git/config',
      '/w/.frapto',
      '/w/.envrc',
      '/w/.env',
      '/w/.env.local',
      '/w/docs/secret.cfg',
    ]);
    const r = protectOverlays('/w', {
      exists: (p) => present.has(p),
      list: () => ['.env', '.env.local', '.envrc', 'README.md', 'src', 'environment.md'],
      extra: ['docs/secret.cfg', 'missing.cfg'],
    });
    expect(r.sort()).toEqual(
      [
        '/w/.git/hooks',
        '/w/.git/config',
        '/w/.frapto',
        '/w/.envrc',
        '/w/.env',
        '/w/.env.local',
        '/w/docs/secret.cfg',
      ].sort(),
    );
  });

  it('skips what does not exist and what would leave the root', () => {
    const r = protectOverlays('/w', {
      exists: (p) => p !== '/w/.frapto',
      list: () => [],
      extra: ['../outside', '/etc/passwd'],
    });
    expect(r).not.toContain('/w/.frapto');
    expect(r.join(' ')).not.toContain('outside');
    expect(r.join(' ')).not.toContain('/etc/passwd');
  });
});

describe('refuseProfile', () => {
  const ctx = {
    home: '/home/u',
    protectedRoots: ['/home/u/.config/frapto', '/home/u/.local/share/frapto'],
  };
  it('refuses /, the home directory, an ancestor of the home directory and an ancestor of a protected root', () => {
    for (const root of [
      '/',
      '/home',
      '/home/u',
      '/home/u/.config',
      '/home/u/.config/frapto',
      '/home/u/.local',
    ])
      expect(refuseProfile(profile({ root }), ctx), root).toBe('profile_refused');
  });
  it('refuses a root inside a protected root', () => {
    expect(refuseProfile(profile({ root: '/home/u/.config/frapto/x' }), ctx)).toBe(
      'profile_refused',
    );
  });
  it('accepts an ordinary project directory, also one inside the home directory', () => {
    expect(refuseProfile(profile({ root: '/home/u/code/proj' }), ctx)).toBeUndefined();
    expect(refuseProfile(profile({ root: '/work/proj' }), ctx)).toBeUndefined();
    expect(refuseProfile(profile({ root: '/home/user2/p' }), ctx)).toBeUndefined(); // prefix is not ancestry
  });
  it('refuses a writable path that is / or the home directory, and any relative path', () => {
    expect(refuseProfile(profile({ writable: ['/'] }), ctx)).toBe('profile_refused');
    expect(refuseProfile(profile({ writable: ['/home/u'] }), ctx)).toBe('profile_refused');
    expect(refuseProfile(profile({ writable: ['x'] }), ctx)).toBe('profile_refused');
    expect(refuseProfile(profile({ root: 'rel' }), ctx)).toBe('profile_refused');
    expect(refuseProfile(profile({ root: '/a/../b' }), ctx)).toBe('profile_refused');
  });
  it('a workspace of / or the home directory is refused (the caller passes real paths: a symlink to the home directory must be resolved first)', () => {
    expect(refuseProfile(profile({ root: '/' }), { home: '/home/u', protectedRoots: [] })).toBe(
      'profile_refused',
    );
    expect(
      refuseProfile(profile({ root: '/home/u' }), { home: '/home/u', protectedRoots: [] }),
    ).toBe('profile_refused');
    expect(
      refuseProfile(profile({ root: '/home/u/' }), { home: '/home/u', protectedRoots: [] }),
    ).toBe('profile_refused');
  });
});

describe('seatbelt', () => {
  it('seatbeltProfile denies by default, allows the root and tmp for writes and denies network when network=false', () => {
    const text = seatbeltProfile(
      profile({ hide: ['/Users/u/.ssh'], protect: ['/work/proj/.git/hooks'] }),
    );
    expect(text).toBe(
      [
        '(version 1)',
        '(deny default)',
        '(allow process-exec)',
        '(allow process-fork)',
        '(allow signal (target self))',
        '(allow sysctl-read)',
        '(allow mach-lookup)',
        '(allow file-read*)',
        '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))',
        '(allow file-write* (subpath "/work/proj") (subpath "/scratch/cmd1"))',
        '(deny file-write* (subpath "/work/proj/.git/hooks"))',
        '(deny file-read* (subpath "/Users/u/.ssh"))',
        '(deny network*)',
        '',
      ].join('\n'),
    );
  });
  it('allows network only when asked, and writes the allow for it', () => {
    expect(seatbeltProfile(profile({ network: true }))).toContain('(allow network*)');
    expect(seatbeltProfile(profile({ network: true }))).not.toContain('(deny network*)');
  });
  it('quotes paths so that a path cannot add rules', () => {
    const text = seatbeltProfile(profile({ root: '/w/a") (allow default) ("b' }));
    expect(text).not.toContain('(allow default)\n');
    expect(text).toContain('\\"');
    expect(text.split('\n').filter((l) => l.startsWith('(allow default'))).toEqual([]);
    expect(() => seatbeltProfile(profile({ root: '/w/a\nb' }))).toThrow(/refus/i);
  });
  it('seatbeltArgv runs sandbox-exec with the profile as one argument and the command after --', () => {
    const r = seatbeltArgv(profile(), { file: '/bin/sh', argv: ['-c', 'echo hi'] });
    expect(r.file).toBe('/usr/bin/sandbox-exec');
    expect(r.argv[0]).toBe('-p');
    expect(r.argv[1]).toBe(seatbeltProfile(profile()));
    expect(r.argv.slice(2)).toEqual(['--', '/bin/sh', '-c', 'echo hi']);
  });
});

describe('detectSandbox', () => {
  it('says unsupported_os on win32 without running anything', async () => {
    const which = vi.fn(() => '/x/bwrap');
    const selfTest = vi.fn(async () => true);
    const s = await detectSandbox({ platform: 'win32', which, selfTest });
    expect(s).toEqual({ state: 'unavailable', reason: 'unsupported_os' });
    expect(which).not.toHaveBeenCalled();
    expect(selfTest).not.toHaveBeenCalled();
  });
  it('says unsupported_os on other platforms', async () => {
    const s = await detectSandbox({
      platform: 'freebsd',
      which: () => '/x',
      selfTest: async () => true,
    });
    expect(s).toEqual({ state: 'unavailable', reason: 'unsupported_os' });
  });
  it('says tool_missing when the tool is not on PATH, without a self-test', async () => {
    const selfTest = vi.fn(async () => true);
    const asked: string[] = [];
    const s = await detectSandbox({
      platform: 'linux',
      which: (n) => (asked.push(n), undefined),
      selfTest,
    });
    expect(s).toEqual({ state: 'unavailable', reason: 'tool_missing' });
    expect(asked).toEqual(['bwrap']);
    expect(selfTest).not.toHaveBeenCalled();
    const m = await detectSandbox({ platform: 'darwin', which: () => undefined, selfTest });
    expect(m).toEqual({ state: 'unavailable', reason: 'tool_missing' });
  });
  it('says self_test_failed when the self test returns false and never reports active', async () => {
    const s = await detectSandbox({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest: async () => false,
    });
    expect(s).toEqual({ state: 'unavailable', reason: 'self_test_failed' });
  });
  it('says self_test_failed when the self test throws', async () => {
    const s = await detectSandbox({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest: async () => {
        throw new Error('boom');
      },
    });
    expect(s).toEqual({ state: 'unavailable', reason: 'self_test_failed' });
  });
  it('reports active, with the kind, only after the self test passed on that kind', async () => {
    const kinds: string[] = [];
    const lin = await detectSandbox({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest: async (k) => (kinds.push(k), true),
    });
    expect(lin).toEqual({ state: 'active', kind: 'bubblewrap', network: true, unixSockets: false }); // the cut was seen
    const mac = await detectSandbox({
      platform: 'darwin',
      which: () => '/usr/bin/sandbox-exec',
      selfTest: async (k) => (kinds.push(k), true),
    });
    expect(mac).toEqual({ state: 'active', kind: 'seatbelt', network: false, unixSockets: false }); // not checked there
    expect(kinds).toEqual(['bubblewrap', 'seatbelt']);
  });
});

describe('selfTestChecks', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const base = (): string => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-selftest-')));
    made.push(d);
    return d;
  };

  it('the self-test reports unavailable when the outside write succeeds', async () => {
    // A wrapper that isolates nothing: both the inside and the outside write succeed.
    const b = base();
    const c = await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: (_p, i) => ({ file: i.file, argv: [...i.argv] }),
    });
    expect(c.writeInside).toBe(true);
    expect(c.outsideBlocked).toBe(false);
    expect(c.ok).toBe(false);
  });

  it('is false when the wrapper cannot even start', async () => {
    const b = base();
    const c = await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: () => ({ file: '/nonexistent/frapto-wrap', argv: [] }),
    });
    expect(c.ok).toBe(false);
    expect(c.writeInside).toBe(false);
    expect(c.outsideBlocked).toBe(false); // "nothing ran" is not "the write was blocked"
  });

  it('is false when the inside write is blocked too (a wrapper that denies everything proves nothing)', async () => {
    const b = base();
    const c = await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: () => ({ file: '/bin/false', argv: [] }),
    });
    expect(c.ok).toBe(false);
  });

  it('a wrapper that runs the script, ignores its failure and exits 0 is still caught by the host-side check', async () => {
    const b = base();
    const c = await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: (_p, i) => ({ file: '/bin/sh', argv: ['-c', '"$@"; exit 0', 'sh', i.file, ...i.argv] }),
    });
    expect(c.outsideBlocked).toBe(false); // the file is on the host
    expect(c.ok).toBe(false);
  });

  it('a wrapper that swallows the script proves nothing: no check passes', async () => {
    const b = base();
    const c = await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: () => ({ file: '/bin/sh', argv: ['-c', 'true'] }),
    });
    expect(c).toMatchObject({
      writeInside: false,
      outsideBlocked: false,
      netCut: false,
      overlayHeld: false,
      ok: false,
    });
  });

  it('cleans up its directories', async () => {
    const b = base();
    await selfTestChecks('bubblewrap', {
      tmpDir: b,
      wrap: (_p, i) => ({ file: i.file, argv: [...i.argv] }),
    });
    expect(readdirSync(b)).toEqual([]);
    mkdirSync(join(b, 'keep'));
  });
});
