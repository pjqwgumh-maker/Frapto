// SPDX-License-Identifier: Apache-2.0
//
// resolveSandbox (a profile out of the configuration and the workspace, or a refusal) and planSandbox (what the
// mode means: off / auto / required). Pure: the file system is injected.

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIDDEN_HOME_PATHS,
  planSandbox,
  resolveSandbox,
  type ResolvedSandbox,
} from './sandbox.js';

const cfg = (over: Partial<{ network: boolean; hide: string[]; writable: string[] }> = {}) => ({
  mode: 'auto' as const,
  network: false,
  hide: [] as string[],
  writable: [] as string[],
  ...over,
});
const fsOf = (existing: string[], dirs: Record<string, string[]> = {}) => ({
  exists: (p: string) => existing.includes(p),
  list: (d: string) => dirs[d] ?? [],
});
const base = (over: Record<string, unknown> = {}) => ({
  kind: 'bubblewrap' as const,
  mode: 'auto' as const,
  config: cfg(),
  root: '/work/p',
  home: '/home/u',
  protectedRoots: ['/home/u/.frapto'],
  bin: '/usr/bin/bwrap',
  ...fsOf([]),
  ...over,
});

describe('resolveSandbox', () => {
  it('a workspace of / or the home directory is refused with profile_refused', () => {
    expect(resolveSandbox(base({ root: '/' }))).toEqual({ ok: false, reason: 'profile_refused' });
    expect(resolveSandbox(base({ root: '/home/u' }))).toEqual({
      ok: false,
      reason: 'profile_refused',
    });
    expect(resolveSandbox(base({ root: '/home' }))).toEqual({
      ok: false,
      reason: 'profile_refused',
    });
  });
  it('a workspace inside a Frapto directory, or a writable path of it, is refused', () => {
    expect(resolveSandbox(base({ root: '/home/u/.frapto/x' })).ok).toBe(false);
    expect(resolveSandbox(base({ config: cfg({ writable: ['/home/u/.frapto'] }) })).ok).toBe(false);
    expect(resolveSandbox(base({ config: cfg({ writable: ['/'] }) })).ok).toBe(false);
  });
  it('a relative root is refused (the caller must pass a real path)', () => {
    expect(resolveSandbox(base({ root: 'work/p' }))).toEqual({
      ok: false,
      reason: 'profile_refused',
    });
  });
  it('the home directory is checked in every spelling the caller knows (extraHomes)', () => {
    expect(resolveSandbox(base({ root: '/srv/other', extraHomes: ['/srv/other'] })).ok).toBe(false);
    expect(resolveSandbox(base({ root: '/srv', extraHomes: ['/srv/h'] })).ok).toBe(false); // an ancestor of it
    expect(resolveSandbox(base({ root: '/srv/other', extraHomes: ['/srv/else'] })).ok).toBe(true);
  });

  it('hide holds the default secret directories that exist and the configured ones', () => {
    const existing = [
      '/home/u/.ssh',
      '/home/u/.aws',
      '/home/u/.netrc',
      '/home/u/.config/gh',
      '/opt/secrets',
      '/home/u/.gnupg',
    ];
    const r = resolveSandbox(
      base({ ...fsOf(existing), config: cfg({ hide: ['/opt/secrets', '/home/u/.gnupg'] }) }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolved.profile.hide).toEqual(
      expect.arrayContaining([
        '/home/u/.ssh',
        '/home/u/.aws',
        '/home/u/.netrc',
        '/home/u/.config/gh',
        '/opt/secrets',
        '/home/u/.gnupg',
      ]),
    );
    expect(r.resolved.profile.hide).not.toContain('/home/u/.kube'); // absent default: left out
    expect(r.resolved.profile.hide.every((h) => !h.startsWith('/home/u/.kube'))).toBe(true);
  });
  it('the default hide list names the usual credential places', () => {
    for (const p of [
      '.ssh',
      '.aws',
      '.gnupg',
      '.netrc',
      '.git-credentials',
      '.npmrc',
      '.config/gh',
    ])
      expect(DEFAULT_HIDDEN_HOME_PATHS).toContain(p);
  });
  it('the Frapto directories are hidden too', () => {
    const r = resolveSandbox(base({ ...fsOf(['/home/u/.frapto']) }));
    expect(r.ok && r.resolved.profile.hide).toContain('/home/u/.frapto');
  });
  it('a hidden path that is the workspace or holds it is dropped, not applied', () => {
    const r = resolveSandbox(
      base({ ...fsOf(['/work']), config: cfg({ hide: ['/work', '/work/p'] }) }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.resolved.profile.hide).not.toContain('/work');
      expect(r.resolved.profile.hide).not.toContain('/work/p');
    }
  });

  it('protect lists the protected paths that exist under the root', () => {
    const existing = [
      '/work/p/.git/hooks',
      '/work/p/.git/config',
      '/work/p/.envrc',
      '/work/p/.env.local',
    ];
    const r = resolveSandbox(
      base({ ...fsOf(existing, { '/work/p': ['.git', '.env.local', 'src'] }) }),
    );
    expect(r.ok && [...r.resolved.profile.protect].sort()).toEqual([...existing].sort());
  });
  it('protect leaves out what does not exist (the documented limit: it can be created inside)', () => {
    const r = resolveSandbox(base({ ...fsOf(['/work/p/.git/config']) }));
    expect(r.ok && r.resolved.profile.protect).toEqual(['/work/p/.git/config']);
  });

  it('writable is the configured list filtered by existence; network follows the config', () => {
    const r = resolveSandbox(
      base({
        ...fsOf(['/data/out']),
        config: cfg({ writable: ['/data/out', '/data/missing'], network: true }),
      }),
    );
    expect(r.ok && r.resolved.profile.writable).toEqual(['/data/out']);
    expect(r.ok && r.resolved.profile.network).toBe(true);
  });
  it('carries the kind, the mode and the pinned tool path', () => {
    const r = resolveSandbox(base({ mode: 'required' }));
    expect(r.ok && r.resolved).toMatchObject({
      kind: 'bubblewrap',
      mode: 'required',
      bin: '/usr/bin/bwrap',
    });
  });
});

describe('the wrapper of a resolved sandbox', () => {
  const resolved = (over: Record<string, unknown> = {}): ResolvedSandbox => {
    const r = resolveSandbox(base(over));
    if (!r.ok) throw new Error('unexpected');
    return r.resolved;
  };
  const inner = { file: '/bin/sh', argv: ['-c', '--', 'echo hi'], cwd: '/work/p' };
  it('wraps the command in the pinned bwrap with the per-call tmp', () => {
    const w = resolved().wrap('/var/tmp/t1', inner);
    expect(w.file).toBe('/usr/bin/bwrap');
    expect(w.argv).toContain('/var/tmp/t1');
    expect(w.argv.slice(-7)).toEqual([
      '--chdir',
      '/work/p',
      '--',
      '/bin/sh',
      '-c',
      '--',
      'echo hi',
    ]);
  });
  it('looks at the file system again at every call: a path that appeared later is protected', () => {
    const existing = new Set<string>();
    const r = resolved({ exists: (p: string) => existing.has(p), list: () => ['.env.later'] });
    const before = r.wrap('/var/tmp/t1', inner).argv.join(' ');
    expect(before).not.toContain('/work/p/.env.later');
    existing.add('/work/p/.env.later');
    const after = r.wrap('/var/tmp/t1', inner).argv;
    const at = after.indexOf('/work/p/.env.later');
    expect(after.slice(at - 1, at + 2)).toEqual([
      '--ro-bind',
      '/work/p/.env.later',
      '/work/p/.env.later',
    ]);
  });
  it('a writable path that vanished is left out instead of making every command fail', () => {
    const existing = new Set<string>(['/data/out']);
    const r = resolved({
      exists: (p: string) => existing.has(p),
      config: cfg({ writable: ['/data/out'] }),
    });
    existing.delete('/data/out');
    expect(() => r.wrap('/var/tmp/t1', inner)).not.toThrow();
    expect(r.wrap('/var/tmp/t1', inner).argv).not.toContain('/data/out');
  });
  it('the seatbelt kind wraps with sandbox-exec at the pinned path', () => {
    const w = resolved({ kind: 'seatbelt', bin: '/usr/bin/sandbox-exec' }).wrap(
      '/var/tmp/t1',
      inner,
    );
    expect(w.file).toBe('/usr/bin/sandbox-exec');
    expect(w.argv.slice(-4)).toEqual(['/bin/sh', '-c', '--', 'echo hi']);
  });
});

describe('planSandbox', () => {
  const active = {
    state: 'active',
    kind: 'bubblewrap',
    network: true,
    unixSockets: false,
  } as const;
  const detected = (status: unknown, bin: string | null = '/usr/bin/bwrap') =>
    ({ status, bin: bin ?? undefined }) as never;
  const mk = (
    mode: 'off' | 'auto' | 'required',
    det: never,
    over: Record<string, unknown> = {},
  ) => {
    const b = base();
    const rest = {
      config: b.config,
      root: b.root,
      home: b.home,
      protectedRoots: b.protectedRoots,
      exists: b.exists,
      list: b.list,
    };
    return planSandbox({ mode, detected: det, ...rest, ...over } as never);
  };

  it('off runs plain and says off, without looking at the detection', () => {
    const p = mk('off', detected(active));
    expect(p).toEqual({ use: 'plain', status: { state: 'off' } });
  });
  it('auto with a working sandbox runs sandboxed and says active', () => {
    const p = mk('auto', detected(active));
    expect(p.use).toBe('sandbox');
    if (p.use === 'sandbox') {
      expect(p.status).toEqual(active);
      expect(p.sandbox.mode).toBe('auto');
      expect(p.sandbox.bin).toBe('/usr/bin/bwrap');
    }
  });
  it('auto without one runs plain and says unavailable with the reason (never active)', () => {
    for (const reason of ['tool_missing', 'self_test_failed', 'unsupported_os'] as const) {
      const p = mk('auto', detected({ state: 'unavailable', reason }, null));
      expect(p).toEqual({ use: 'plain', status: { state: 'unavailable', reason } });
    }
  });
  it('auto with a refused profile runs plain and says unavailable/profile_refused', () => {
    const p = mk('auto', detected(active), { root: '/home/u' });
    expect(p).toEqual({
      use: 'plain',
      status: { state: 'unavailable', reason: 'profile_refused' },
    });
  });
  it('the network claim is only made when the config really cuts the network', () => {
    const cut = mk('auto', detected(active), { config: cfg({ network: false }) });
    const open = mk('auto', detected(active), { config: cfg({ network: true }) });
    expect(cut.status).toEqual({ ...active, network: true });
    expect(open.status).toEqual({ ...active, network: false });
    expect(open.use).toBe('sandbox');
  });
  it('required with a working sandbox runs sandboxed', () => {
    const p = mk('required', detected(active));
    expect(p.use).toBe('sandbox');
    if (p.use === 'sandbox') expect(p.sandbox.mode).toBe('required');
  });
  it('required without one refuses, with the reason, and never runs plain', () => {
    for (const reason of ['tool_missing', 'self_test_failed', 'unsupported_os'] as const) {
      const p = mk('required', detected({ state: 'unavailable', reason }, null));
      expect(p).toEqual({ use: 'refuse', reason, status: { state: 'unavailable', reason } });
    }
  });
  it('required with a refused profile refuses', () => {
    const p = mk('required', detected(active), { root: '/' });
    expect(p).toEqual({
      use: 'refuse',
      reason: 'profile_refused',
      status: { state: 'unavailable', reason: 'profile_refused' },
    });
  });
  it('an active status without a pinned path is not trusted: unavailable, not a guess', () => {
    const p = mk('required', detected(active, null));
    expect(p.use).toBe('refuse');
    const q = mk('auto', detected(active, null));
    expect(q).toEqual({ use: 'plain', status: { state: 'unavailable', reason: 'tool_missing' } });
  });
});
