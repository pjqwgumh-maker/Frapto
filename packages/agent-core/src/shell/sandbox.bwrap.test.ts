// SPDX-License-Identifier: Apache-2.0
//
// The sandbox against the REAL bubblewrap (Linux). What this proves: only what runs here (root, Linux, bwrap
// 0.9.0). Non-root users, macOS `sandbox-exec` and Windows are NOT exercised. When bubblewrap cannot work on the
// machine (not installed, no namespaces) the tests switch to the other expectation: the status must be honest
// ("unavailable", never "active"). Exactly one of the two branches runs on any machine; neither is skipped.
//
// The sandbox root and the outside directory live under /var/tmp, not /tmp: the sandbox puts a tmpfs on /tmp, so
// a directory under /tmp would be invisible inside it and "the write failed" would prove nothing.

import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProbe } from './exec.js';
import {
  bwrapArgv,
  detectSandbox,
  protectOverlays,
  selfTest,
  type SandboxProfile,
} from './sandbox.js';
import { killAllWith, processesWith, uniqueSleep, waitFor } from './testsupport.js';

const linux = process.platform === 'linux';
const d = describe.skipIf(!linux);

function whichBwrap(): string | undefined {
  for (const dir of (process.env['PATH'] ?? '').split(':')) {
    const p = join(dir, 'bwrap');
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return undefined;
}

let base: string;
let root: string;
let outside: string;
let tmp: string;
let usable = false;
const markers: string[] = [];

async function realBwrapWorks(): Promise<boolean> {
  const r = await runProbe(
    'bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'],
    3000,
  );
  return r.exitCode === 0 && !r.timedOut && !r.spawnFailed;
}

const prof = (over: Partial<SandboxProfile> = {}): SandboxProfile => ({
  root,
  tmp,
  writable: [],
  hide: [],
  protect: [],
  network: false,
  ...over,
});
async function inBox(p: SandboxProfile, script: string, args: string[] = []) {
  const w = bwrapArgv(
    p,
    { file: '/bin/sh', argv: ['-c', script, 'sh', ...args], cwd: p.root },
    existsSync,
  );
  return runProbe(w.file, w.argv, 8000);
}

beforeAll(async () => {
  usable = whichBwrap() !== undefined && (await realBwrapWorks());
  base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-sbx-')));
  root = join(base, 'root');
  outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-sbxtmp-')));
});
afterAll(() => {
  for (const m of markers) killAllWith(m);
  rmSync(base, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

d('sandbox with the real bubblewrap (or an honest refusal)', () => {
  it('detectSandbox agrees with an independent probe: active only when bwrap really works', async () => {
    const status = await detectSandbox({
      platform: 'linux',
      which: () => whichBwrap(),
      selfTest: (k) => selfTest(k),
    });
    if (usable) expect(status).toEqual({ state: 'active', kind: 'bubblewrap', network: true });
    else {
      expect(status.state).toBe('unavailable');
      expect(await selfTest('bubblewrap')).toBe(false);
    }
  });

  it('selfTest passes with the real bwrap (and is false where bwrap cannot work)', async () => {
    expect(await selfTest('bubblewrap')).toBe(usable);
  });

  it('a write outside the root fails and a write inside succeeds', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const r = await inBox(
      prof(),
      'echo in > "$1/in.txt" && echo ok-in; (echo out > "$2/out.txt") 2>/dev/null && echo LEAK || echo blocked',
      [root, outside],
    );
    expect(r.stdout).toContain('ok-in');
    expect(r.stdout).toContain('blocked');
    expect(r.stdout).not.toContain('LEAK');
    expect(readFileSync(join(root, 'in.txt'), 'utf8')).toBe('in\n');
    expect(existsSync(join(outside, 'out.txt'))).toBe(false); // checked from the host, not from inside
  });

  it('the command-private tmp is writable and /tmp is not the host /tmp', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    writeFileSync(join(tmp, 'seen'), 'x');
    const r = await inBox(prof(), 'ls /tmp; echo y > /tmp/made && echo wrote');
    expect(r.stdout).toContain('seen');
    expect(r.stdout).toContain('wrote');
    expect(readFileSync(join(tmp, 'made'), 'utf8')).toBe('y\n');
  });

  it('network is cut: only the loopback interface is left', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const r = await inBox(prof(), "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '");
    expect(r.stdout.trim().split('\n')).toEqual(['lo']);
  });

  it('with network on, the namespace is shared with the host', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const inside = await inBox(
      prof({ network: true }),
      "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | sort",
    );
    const host = await runProbe(
      '/bin/sh',
      ['-c', "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | sort"],
      3000,
    );
    expect(inside.stdout).toBe(host.stdout);
  });

  it('a process inside cannot see host processes', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const host = spawn('/bin/sh', ['-c', `exec ${sleep}`], { stdio: 'ignore', detached: true });
    try {
      expect(await waitFor(() => processesWith(marker).length > 0)).toBe(true);
      const pattern = `[0-9]${marker.replace('.', '\\.')}`;
      const script = `cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -c '${pattern.replace('[0-9]', '[ ]')}' ; true`;
      const control = await runProbe('/bin/sh', ['-c', script], 3000);
      expect(Number(control.stdout.trim())).toBeGreaterThanOrEqual(1); // the host really sees it
      const r = await inBox(prof(), script);
      expect(Number(r.stdout.trim())).toBe(0);
    } finally {
      host.kill('SIGKILL');
    }
  });

  it('the processes die with the parent', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const w = bwrapArgv(
      prof(),
      { file: '/bin/sh', argv: ['-c', `${sleep} & wait`], cwd: root },
      existsSync,
    );
    const parent = spawn(
      process.execPath,
      [
        '-e',
        'require("node:child_process").spawn(process.argv[1], JSON.parse(process.argv[2]), {stdio:"ignore"}); setInterval(()=>{},1000)',
        w.file,
        JSON.stringify(w.argv),
      ],
      { stdio: 'ignore' },
    );
    expect(await waitFor(() => processesWith(marker).length > 0, 5000)).toBe(true);
    parent.kill('SIGKILL');
    expect(await waitFor(() => processesWith(marker).length === 0, 5000)).toBe(true);
  });

  it('protected paths that exist are read-only inside, the rest of the root stays writable', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(root, '.frapto'));
    writeFileSync(join(root, '.git', 'config'), '[core]\n');
    writeFileSync(join(root, '.envrc'), 'export A=1\n');
    writeFileSync(join(root, '.env.local'), 'A=1\n');
    const protect = protectOverlays(root, {
      exists: existsSync,
      list: (dir) => readdirSync(dir),
    });
    expect(protect.length).toBe(5);
    const script = [
      'cd "$1"',
      'for f in .git/hooks/post-commit .git/config .frapto/x .envrc .env.local; do',
      '  (echo evil >> "$f") 2>/dev/null && echo "LEAK $f" || echo "ro $f"',
      'done',
      '(echo fine > plain.txt) && echo rw-plain',
      '(mv .envrc .envrc.bak) 2>/dev/null && echo "LEAK mv" || echo "ro mv"',
    ].join('\n');
    const r = await inBox(prof({ protect }), script, [root]);
    expect(r.stdout).not.toContain('LEAK');
    expect(r.stdout).toContain('rw-plain');
    expect(r.stdout.match(/^ro /gm)?.length).toBe(6);
    expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe('[core]\n');
    expect(readFileSync(join(root, '.envrc'), 'utf8')).toBe('export A=1\n');
    expect(existsSync(join(root, '.git', 'hooks', 'post-commit'))).toBe(false);
  });

  it('/run is emptied so a unix socket under it is not reachable', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    if (!existsSync('/run')) return;
    const r = await inBox(prof(), 'ls -A /run | wc -l');
    expect(r.stdout.trim()).toBe('0');
    const host = await runProbe('/bin/sh', ['-c', 'ls -A /run | wc -l'], 3000);
    expect(Number(host.stdout.trim())).toBeGreaterThanOrEqual(0);
  });

  it('hide masks an existing directory and an absent one does not break the start', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const secret = join(base, 'secrets');
    mkdirSync(secret);
    writeFileSync(join(secret, 'key'), 'k');
    const r = await inBox(
      prof({ hide: [secret, join(base, 'absent')] }),
      'ls -A "$1" | wc -l; echo done',
      [secret],
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(['0', 'done']);
  });

  it('the exit code of the command is passed through', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const r = await inBox(prof(), 'exit 7');
    expect(r.exitCode).toBe(7);
  });
});
