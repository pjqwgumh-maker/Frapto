// SPDX-License-Identifier: Apache-2.0
// Hard links to protected files: single-flight scan, per-tree budgets, fail closed, and the seam walkers use.
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDirs } from '@frapto/relay-client';
import { Workspace, type WorkspaceOptions } from './workspace.js';
import type { PathVerdict } from './types.js';

const isWin = process.platform === 'win32';
const POSIX = ' [POSIX only: hard links and inodes]';

let base: string;
let proj: string;
let home: string;
let fh: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-hl-')));
  chmodSync(base, 0o700);
  proj = join(base, 'proj');
  home = join(base, 'home');
  fh = join(base, 'fh');
  for (const d of [proj, home, fh]) mkdirSync(d);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(base, { recursive: true, force: true });
});

const open = (extra: Partial<WorkspaceOptions> = {}) =>
  Workspace.open(proj, {
    dirs: resolveDirs({ FRAPTO_HOME: fh }, process.platform, home),
    home,
    ...extra,
  });

function many(dir: string, n: number): void {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `s${i}.jsonl`), '');
}
function denied(v: PathVerdict): string {
  if (v.ok) throw new Error(`expected a refusal, got ok (${v.real})`);
  expect(v.reason).toBe('protected');
  return v.message;
}

describe.skipIf(isWin)(`hard links to protected files${POSIX}`, () => {
  it('300 concurrent resolves of hard-linked files run ONE scan, and finish in reasonable time', async () => {
    many(join(fh, 'data', 'sessions'), 3500);
    writeFileSync(join(proj, 'plain.txt'), 'x');
    const names = Array.from({ length: 300 }, (_, i) => `l${i}.txt`);
    for (const n of names) linkSync(join(proj, 'plain.txt'), join(proj, n));
    const ws = await open();
    const t0 = Date.now();
    const out = await Promise.all(names.map((n) => ws.resolve(n, 'read')));
    const ms = Date.now() - t0;
    expect(out.every((v) => v.ok)).toBe(true);
    expect(ws.diagnostics.identityScans).toBe(1);
    // generous: the unfixed code needed ~24 s for this shape
    expect(ms).toBeLessThan(5000);
    // and the next calls reuse the table
    await Promise.all(names.map((n) => ws.resolve(n, 'read')));
    expect(ws.diagnostics.identityScans).toBe(1);
  });

  it('a 4,500-file data directory does not switch off the protection of ~/.ssh (per-tree budgets)', async () => {
    many(join(fh, 'data', 'sessions'), 4500);
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_rsa'), 'KEY');
    linkSync(join(home, '.ssh', 'id_rsa'), join(proj, 'hl'));
    writeFileSync(join(proj, 'plain'), 'x');
    linkSync(join(proj, 'plain'), join(proj, 'plain2'));
    const ws = await open();
    expect(denied(await ws.resolve('hl', 'read'))).toMatch(/hard link/);
    denied(await ws.resolve('hl', 'write'));
    // the data tree is low value: running out of budget there does not condemn every hard-linked file
    expect((await ws.resolve('plain2', 'read')).ok).toBe(true);
  });

  it('the Frapto top-level files are found first even in a huge data directory', async () => {
    many(join(fh, 'data', 'sessions'), 4500);
    writeFileSync(join(fh, 'data', 'trusted-projects.json'), '{}');
    linkSync(join(fh, 'data', 'trusted-projects.json'), join(proj, 'trust-copy'));
    const ws = await open();
    denied(await ws.resolve('trust-copy', 'read'));
  });

  it('when the scan of a credential tree is cut short, a hard-linked file that cannot be ruled out is refused (fail closed)', async () => {
    mkdirSync(join(home, '.aws'));
    for (let i = 0; i < 60; i++) writeFileSync(join(home, '.aws', `f${i}`), '');
    writeFileSync(join(proj, 'plain'), 'x');
    linkSync(join(proj, 'plain'), join(proj, 'plain2'));
    writeFileSync(join(proj, 'solo'), 'x');
    const small = await open({ hardLinkScan: { entryBudget: 20 } });
    const msg = denied(await small.resolve('plain2', 'read'));
    expect(msg).toMatch(/unverifiable_hardlink/);
    // a file with a single link cannot be a link to anything protected
    expect((await small.resolve('solo', 'read')).ok).toBe(true);
    // with the default budget the same tree is scanned completely and the file is fine
    const full = await open();
    expect((await full.resolve('plain2', 'read')).ok).toBe(true);
  });

  it('the data tree has its own, smaller budget: what lies beyond it is a documented gap, never a fail-closed trigger', async () => {
    many(join(fh, 'data', 'sessions'), 50);
    const names = Array.from({ length: 50 }, (_, i) => `s${i}.jsonl`);
    for (const n of names) linkSync(join(fh, 'data', 'sessions', n), join(proj, `x-${n}`));
    const count = async (ws: Workspace): Promise<number> => {
      const out = await Promise.all(names.map((n) => ws.resolve(`x-${n}`, 'read')));
      return out.filter((v) => !v.ok).length;
    };
    expect(await count(await open({ hardLinkScan: { entryBudget: 1000, dataBudget: 1000 } }))).toBe(
      50,
    );
    const small = await count(await open({ hardLinkScan: { entryBudget: 1000, dataBudget: 3 } }));
    expect(small).toBeLessThanOrEqual(1); // data root, sessions/, one file
  });

  it('a protected file created after the table was built is found when the table is older than ~2 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(proj, 'plain'), 'x');
    linkSync(join(proj, 'plain'), join(proj, 'plain2'));
    const ws = await open();
    expect((await ws.resolve('plain2', 'read')).ok).toBe(true); // builds the table
    writeFileSync(join(home, '.ssh', 'newkey'), 'KEY');
    linkSync(join(home, '.ssh', 'newkey'), join(proj, 'late'));
    vi.setSystemTime(new Date('2026-01-01T00:00:03Z'));
    denied(await ws.resolve('late', 'read'));
    expect(ws.diagnostics.identityScans).toBe(2);
  });

  it('a miss does not rescan more than once per 2 s (a node_modules walk must stay cheap)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    writeFileSync(join(proj, 'plain'), 'x');
    for (let i = 0; i < 20; i++) linkSync(join(proj, 'plain'), join(proj, `p${i}`));
    const ws = await open();
    for (let i = 0; i < 20; i++) await ws.resolve(`p${i}`, 'read');
    expect(ws.diagnostics.identityScans).toBe(1);
  });
});

describe.skipIf(isWin)(
  `the seam tool walkers use: prepare, isProtectedPath, isProtectedFile${POSIX}`,
  () => {
    it('prepare() then synchronous answers for directories and for files with their lstat', async () => {
      mkdirSync(join(home, '.ssh'));
      writeFileSync(join(home, '.ssh', 'id_rsa'), 'KEY');
      linkSync(join(home, '.ssh', 'id_rsa'), join(proj, 'hl'));
      writeFileSync(join(proj, 'a.txt'), 'x');
      writeFileSync(join(proj, 'b.txt'), 'x');
      linkSync(join(proj, 'b.txt'), join(proj, 'b2.txt'));
      const ws = await open();
      await ws.prepare();
      expect(ws.isProtectedPath(join(home, '.ssh'))).toBe(true);
      expect(ws.isProtectedPath(join(home, '.ssh', 'id_rsa'))).toBe(true);
      expect(ws.isProtectedPath(join(fh, 'run'))).toBe(true);
      expect(ws.isProtectedPath(proj)).toBe(false);
      const st = (n: string) => lstatSync(join(proj, n), { bigint: true });
      expect(ws.isProtectedFile(join(proj, 'hl'), st('hl'))).toBe(true);
      expect(ws.isProtectedFile(join(proj, 'a.txt'), st('a.txt'))).toBe(false);
      expect(ws.isProtectedFile(join(proj, 'b2.txt'), st('b2.txt'))).toBe(false);
      // number stats work as well
      expect(ws.isProtectedFile(join(proj, 'hl'), lstatSync(join(proj, 'hl')))).toBe(true);
      // path rules apply to files too
      expect(ws.isProtectedFile(join(home, '.ssh', 'id_rsa'), st('a.txt'))).toBe(true);
    });

    it('without prepare() the answer for a multiply-linked file is "protected" (fail closed), single links are not', async () => {
      writeFileSync(join(proj, 'b.txt'), 'x');
      linkSync(join(proj, 'b.txt'), join(proj, 'b2.txt'));
      writeFileSync(join(proj, 'c.txt'), 'x');
      const ws = await open();
      expect(ws.isProtectedFile(join(proj, 'b2.txt'), lstatSync(join(proj, 'b2.txt')))).toBe(true);
      expect(ws.isProtectedFile(join(proj, 'c.txt'), lstatSync(join(proj, 'c.txt')))).toBe(false);
    });

    it('a walker that prepared sees a truncated scan as unverifiable for multiply-linked files', async () => {
      mkdirSync(join(home, '.aws'));
      for (let i = 0; i < 60; i++) writeFileSync(join(home, '.aws', `f${i}`), '');
      writeFileSync(join(proj, 'b.txt'), 'x');
      linkSync(join(proj, 'b.txt'), join(proj, 'b2.txt'));
      const ws = await open({ hardLinkScan: { entryBudget: 20 } });
      await ws.prepare();
      expect(ws.isProtectedFile(join(proj, 'b2.txt'), lstatSync(join(proj, 'b2.txt')))).toBe(true);
    });
  },
);
