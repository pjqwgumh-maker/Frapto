// SPDX-License-Identifier: Apache-2.0
//
// A profile whose root lies inside a Frapto directory (an MCP server's private directory inside the data directory):
// the directory is hidden whole and the root is bound back on top, so nothing else in it can be reached, however late
// it was made. Without `revealIn` the same root is refused, as before.
import { describe, expect, it } from 'vitest';
import {
  bwrapArgv,
  refuseProfile,
  resolveSandbox,
  seatbeltProfile,
  type SandboxProfile,
} from './sandbox.js';

const DATA = '/home/u/.local/share/frapto';
const ROOT = `${DATA}/mcp/a`;
const base = {
  kind: 'bubblewrap' as const,
  mode: 'auto' as const,
  config: { network: false, hide: [], writable: [] },
  root: ROOT,
  home: '/home/u',
  protectedRoots: [DATA, '/home/u/.config/frapto'],
  bin: '/usr/bin/bwrap',
  exists: () => true,
  list: () => [],
};

describe('a root inside a protected root', () => {
  it('is refused without revealIn, as before', () => {
    expect(resolveSandbox(base)).toEqual({ ok: false, reason: 'profile_refused' });
  });

  it('is accepted with revealIn; the protected root is hidden whole and the root is the reveal', () => {
    // the home is above the data here, so the home check is the other one: use a home elsewhere
    const r = resolveSandbox({ ...base, home: '/home/other', revealIn: [DATA] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.resolved.profile.hide).toContain(DATA);
    expect(r.resolved.profile.reveal).toEqual([ROOT]);
  });

  it('bwrap: the hiding comes before the binding back, and the other servers are not named at all', () => {
    const r = resolveSandbox({ ...base, home: '/home/other', revealIn: [DATA] });
    if (!r.ok) throw new Error('refused');
    const argv = r.resolved.wrap('/var/tmp/t', { file: '/bin/true', argv: [], cwd: ROOT }).argv;
    const hide = argv.findIndex((a, i) => a === '--tmpfs' && argv[i + 1] === DATA);
    const back = argv.findIndex(
      (a, i) => a === '--bind' && argv[i + 1] === ROOT && argv[i + 2] === ROOT && i > hide,
    );
    expect(hide).toBeGreaterThan(0);
    expect(back).toBeGreaterThan(hide);
    expect(
      argv.filter((a) => a.startsWith(`${DATA}/`) && !(a === ROOT || a.startsWith(`${ROOT}/`))),
    ).toEqual([]);
  });

  it('only a root STRICTLY inside, and only a listed one: the data directory itself, an ancestor of it and a sibling directory stay refused', () => {
    for (const root of [DATA, '/home/u/.local/share', `/home/u/.config/frapto/x`]) {
      expect(resolveSandbox({ ...base, home: '/home/other', root, revealIn: [DATA] })).toEqual({
        ok: false,
        reason: 'profile_refused',
      });
    }
  });

  it('a writable path inside the protected root is still refused', () => {
    const r = resolveSandbox({
      ...base,
      home: '/home/other',
      revealIn: [DATA],
      config: { network: false, hide: [], writable: [`${DATA}/sessions`] },
    });
    expect(r).toEqual({ ok: false, reason: 'profile_refused' });
  });

  it('refuseProfile: revealIn lets the root through, nothing else', () => {
    const p: SandboxProfile = {
      root: ROOT,
      tmp: '/var/tmp/t',
      writable: [],
      hide: [],
      protect: [],
      network: false,
    };
    const ctx = { home: '/home/other', protectedRoots: [DATA] };
    expect(refuseProfile(p, ctx)).toBe('profile_refused');
    expect(refuseProfile(p, { ...ctx, revealIn: [DATA] })).toBeUndefined();
    expect(refuseProfile({ ...p, root: DATA }, { ...ctx, revealIn: [DATA] })).toBe(
      'profile_refused',
    );
    expect(refuseProfile({ ...p, writable: [`${DATA}/x`] }, { ...ctx, revealIn: [DATA] })).toBe(
      'profile_refused',
    );
  });

  it('a relative reveal path is refused by bwrapArgv, and the seatbelt profile allows reading it again after the denial', () => {
    const p: SandboxProfile = {
      root: ROOT,
      tmp: '/var/tmp/t',
      writable: [],
      hide: [DATA],
      protect: [],
      reveal: [ROOT],
      network: false,
    };
    expect(() =>
      bwrapArgv({ ...p, reveal: ['rel'] }, { file: 'x', argv: [], cwd: ROOT }, () => true),
    ).toThrow(/absolute/);
    const sb = seatbeltProfile(p).split('\n');
    const deny = sb.findIndex((l) => l.startsWith('(deny file-read*') && l.includes(DATA));
    const allow = sb.findIndex((l) => l === `(allow file-read* (subpath "${ROOT}"))`);
    expect(deny).toBeGreaterThan(0);
    expect(allow).toBeGreaterThan(deny);
  });
});
