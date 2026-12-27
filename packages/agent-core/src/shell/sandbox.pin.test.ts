// SPDX-License-Identifier: Apache-2.0
//
// The sandbox tool is found ONCE, by an absolute path out of a fixed list of system directories (never PATH, which
// a project or an environment variable can steer), and that exact path is what every later start uses.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bwrapArgv,
  detectSandbox,
  detectSandboxPinned,
  findSandboxTool,
  selfTestChecks,
  type SandboxProfile,
} from './sandbox.js';

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmpd = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-pin-')));
  made.push(d);
  return d;
};
const script = (dir: string, name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

const profile: SandboxProfile = {
  root: '/w/p',
  tmp: '/t/x',
  writable: [],
  hide: [],
  protect: [],
  network: false,
};
const inner = { file: '/bin/sh', argv: ['-c', 'true'], cwd: '/w/p' };

describe('the pinned tool path', () => {
  it('bwrapArgv starts exactly the file it is given and defaults to the bare name', () => {
    expect(bwrapArgv(profile, inner, () => false).file).toBe('bwrap');
    expect(bwrapArgv(profile, inner, () => false, '/opt/sbx/bwrap').file).toBe('/opt/sbx/bwrap');
  });
  it('bwrapArgv refuses a given file that is not an absolute path', () => {
    expect(() => bwrapArgv(profile, inner, () => false, 'bin/bwrap')).toThrow(/absolute/);
    expect(() => bwrapArgv(profile, inner, () => false, './bwrap')).toThrow(/absolute/);
    expect(() => bwrapArgv(profile, inner, () => false, '')).toThrow(/absolute/);
  });

  it('findSandboxTool takes the first executable regular file of the listed directories', () => {
    const a = tmpd();
    const b = tmpd();
    writeFileSync(join(a, 'bwrap'), 'not executable');
    chmodSync(join(a, 'bwrap'), 0o644);
    const real = script(b, 'bwrap', 'exit 0');
    expect(findSandboxTool('bwrap', { dirs: [a, b] })).toBe(real);
    expect(findSandboxTool('bwrap', { dirs: [a] })).toBeUndefined();
  });
  it('findSandboxTool ignores relative directories and never reads PATH', () => {
    const planted = tmpd();
    script(planted, 'bwrap', 'exit 0');
    const was = process.env['PATH'];
    process.env['PATH'] = `${planted}:${was ?? ''}`;
    try {
      expect(findSandboxTool('bwrap', { dirs: ['relative/dir', '.', ''] })).toBeUndefined();
      expect(findSandboxTool('bwrap', { dirs: ['/nonexistent-frapto-dir'] })).toBeUndefined();
      // the default list is system directories: the planted one is not among them
      expect(findSandboxTool('bwrap')).not.toBe(join(planted, 'bwrap'));
    } finally {
      process.env['PATH'] = was;
    }
  });
  it('findSandboxTool does not accept a name that is a path', () => {
    const a = tmpd();
    script(a, 'bwrap', 'exit 0');
    expect(findSandboxTool('../bwrap', { dirs: [a] })).toBeUndefined();
    expect(findSandboxTool('a/bwrap', { dirs: [a] })).toBeUndefined();
  });

  it('findSandboxTool: a name with a slash is refused even when it would exist, a relative directory even when it resolves, a directory named like the tool is not a tool', () => {
    const a = tmpd();
    mkdirSync(join(a, 'sub'));
    script(join(a, 'sub'), 'bwrap', 'exit 0');
    expect(findSandboxTool('sub/bwrap', { dirs: [a] })).toBeUndefined();
    const b = tmpd();
    script(b, 'bwrap', 'exit 0');
    const rel = relative(process.cwd(), b);
    expect(isAbsolute(rel)).toBe(false);
    expect(findSandboxTool('bwrap', { dirs: [rel] })).toBeUndefined();
    const c = tmpd();
    mkdirSync(join(c, 'bwrap'), { mode: 0o755 });
    expect(findSandboxTool('bwrap', { dirs: [c] })).toBeUndefined();
  });

  it('detectSandboxPinned reports the path that `which` found, and passes it to the self-test', async () => {
    const selfTest = vi.fn(async () => true);
    const r = await detectSandboxPinned({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest,
    });
    expect(r.status).toMatchObject({ state: 'active', kind: 'bubblewrap' });
    expect(r.bin).toBe('/usr/bin/bwrap');
    expect(selfTest).toHaveBeenCalledWith('bubblewrap', '/usr/bin/bwrap');
  });
  it('a `which` answer that is not an absolute path is tool_missing and nothing is run', async () => {
    const selfTest = vi.fn(async () => true);
    for (const answer of ['bwrap', './bwrap', 'bin/bwrap', '']) {
      const r = await detectSandboxPinned({ platform: 'linux', which: () => answer, selfTest });
      expect(r).toEqual({
        status: { state: 'unavailable', reason: 'tool_missing' },
        bin: undefined,
      });
    }
    expect(selfTest).not.toHaveBeenCalled();
  });
  it('an unavailable result carries no path, and detectSandbox still answers with the status alone', async () => {
    const r = await detectSandboxPinned({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest: async () => false,
    });
    expect(r).toEqual({
      status: { state: 'unavailable', reason: 'self_test_failed' },
      bin: undefined,
    });
    const s = await detectSandbox({
      platform: 'linux',
      which: () => '/usr/bin/bwrap',
      selfTest: async () => true,
    });
    expect(s.state).toBe('active');
  });

  it('the self-test starts the pinned file and nothing found through PATH', async () => {
    const dir = tmpd();
    const log = join(dir, 'log');
    const fake = script(dir, 'fake-bwrap', `echo "$0" >> '${log}'; exit 1`);
    const planted = tmpd();
    script(planted, 'bwrap', `echo PATH-LOOKUP >> '${log}'; exit 1`);
    const was = process.env['PATH'];
    process.env['PATH'] = `${planted}:${was ?? ''}`;
    try {
      const r = await selfTestChecks('bubblewrap', { bin: fake });
      expect(r.ok).toBe(false);
    } finally {
      process.env['PATH'] = was;
    }
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines)).toEqual(new Set([fake]));
  });
  it('a pinned file that does not exist makes the self-test fail instead of searching', async () => {
    const r = await selfTestChecks('bubblewrap', { bin: '/nonexistent-frapto-dir/bwrap' });
    expect(r.ok).toBe(false);
  });
});
