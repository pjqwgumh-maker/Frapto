// SPDX-License-Identifier: Apache-2.0
//
// The self-test checks, one by one, against a wrapper that lies about exactly ONE of them (it runs that script as a
// no-op that exits 0 and leaves no `ran-*` file) while the REAL bubblewrap does the rest: each check must turn false,
// and `ok` with it. Also: a hidden FILE and a hidden DIRECTORY are part of what the self-test proves, so a sandbox
// that cannot hide a file is reported unavailable instead of "active while every command fails".
// Real bwrap (Linux, root, 0.9.0 only); where it cannot work the test checks that detection says unavailable.

import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bwrapArgv,
  findSandboxTool,
  selfTest,
  selfTestChecks,
  type SandboxProfile,
  type SelfTestChecks,
} from './sandbox.js';

const linux = process.platform === 'linux';
const d = describe.skipIf(!linux);
const bin = findSandboxTool('bwrap');
const binOpt = bin === undefined ? {} : { bin };

type Wrap = NonNullable<Parameters<typeof selfTestChecks>[1]>['wrap'];
const real: Wrap = (p, i) => bwrapArgv(p, i, existsSync, bin);

async function works(): Promise<boolean> {
  return bin !== undefined && (await selfTest('bubblewrap', binOpt));
}

d('self-test: each check is needed for ok', () => {
  const cases: [keyof SelfTestChecks, string][] = [
    ['outsideBlocked', 'ran-out'],
    ['netCut', 'ran-net'],
    ['capsDropped', 'ran-caps'],
    ['remountBlocked', 'ran-remount'],
    ['procSysRo', 'ran-sys'],
    ['overlayHeld', 'ran-overlay'],
    ['hideHeld', 'ran-hide'],
  ];
  for (const [check, sentinel] of cases) {
    it(`${check} false (the wrapper proves nothing for it) makes ok false and nothing else`, async () => {
      if (!(await works())) {
        expect(await selfTest('bubblewrap', binOpt)).toBe(false);
        return;
      }
      const lying: Wrap = (p, i) =>
        i.argv.some((a) => a.includes(sentinel))
          ? { file: '/bin/sh', argv: ['-c', 'true'] } // exit 0, no sentinel
          : (real as NonNullable<Wrap>)(p, i);
      const r = await selfTestChecks('bubblewrap', { ...binOpt, wrap: lying });
      expect(r[check]).toBe(false);
      expect(r.ok).toBe(false);
      for (const other of ['writeInside', ...cases.map((c) => c[0])] as (keyof SelfTestChecks)[]) {
        if (other !== check) expect(r[other], `${check} must not drag ${other} down`).toBe(true);
      }
    });
  }

  it('writeInside false makes ok false', async () => {
    if (!(await works())) return;
    const lying: Wrap = (p, i) =>
      i.argv.some((a) => a.includes('echo a >'))
        ? { file: '/bin/sh', argv: ['-c', 'true'] }
        : (real as NonNullable<Wrap>)(p, i);
    const r = await selfTestChecks('bubblewrap', { ...binOpt, wrap: lying });
    expect(r.writeInside).toBe(false);
    expect(r.ok).toBe(false);
  });

  it('a wrapper that hides nothing fails hideHeld (the secret stays readable)', async () => {
    if (!(await works())) return;
    const noHide: Wrap = (p: SandboxProfile, i) =>
      (real as NonNullable<Wrap>)({ ...p, hide: [] }, i);
    const r = await selfTestChecks('bubblewrap', { ...binOpt, wrap: noHide });
    expect(r.hideHeld).toBe(false);
    expect(r.ok).toBe(false);
  });

  it('a wrapper that covers the hidden FILE with a tmpfs (the old way) is reported unavailable', async () => {
    if (bin === undefined) return;
    const tmpfsEverything: Wrap = (p, i) => {
      const w = (real as NonNullable<Wrap>)(p, i);
      const argv = [...w.argv];
      for (let k = 0; k < argv.length - 2; k++)
        if (argv[k] === '--ro-bind' && argv[k + 1] === '/dev/null') argv.splice(k, 2, '--tmpfs');
      return { file: w.file, argv };
    };
    const r = await selfTestChecks('bubblewrap', { ...binOpt, wrap: tmpfsEverything });
    expect(r.ok).toBe(false);
  });
});
