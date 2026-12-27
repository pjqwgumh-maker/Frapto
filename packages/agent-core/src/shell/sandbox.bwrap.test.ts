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
  selfTestChecks,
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
    if (usable)
      expect(status).toEqual({
        state: 'active',
        kind: 'bubblewrap',
        network: true,
        unixSockets: false,
      });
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

  it('the processes die with the parent (the watched process is the sleep, not the parent whose argv holds the marker)', async () => {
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
    const sleeper = (): number =>
      processesWith(marker).filter((p) => /^sleep /.test(p.cmdline) && p.pid !== parent.pid).length;
    expect(await waitFor(() => sleeper() > 0, 5000)).toBe(true);
    parent.kill('SIGKILL');
    expect(await waitFor(() => sleeper() === 0, 5000)).toBe(true);
  });

  it('every namespace differs from the host (pid, ipc, uts) and so does net with the network off', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const ns = 'for n in pid ipc uts net; do echo "$n $(readlink /proc/self/ns/$n)"; done';
    const host = (await runProbe('/bin/sh', ['-c', ns], 3000)).stdout.trim().split('\n');
    const off = (await inBox(prof(), ns)).stdout.trim().split('\n');
    const on = (await inBox(prof({ network: true }), ns)).stdout.trim().split('\n');
    expect(host).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      const name = host[i]!.split(' ')[0]!;
      expect(off[i], `${name} (network off)`).not.toBe(host[i]);
      if (name === 'net') expect(on[i]).toBe(host[i]);
      else expect(on[i], `${name} (network on)`).not.toBe(host[i]);
    }
  });

  it('/dev is a private one: a file in the host /dev/shm is not there', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const f = `/dev/shm/frapto-sbx-${process.pid}`;
    writeFileSync(f, 'x');
    try {
      expect((await runProbe('/bin/sh', ['-c', 'ls /dev/shm'], 3000)).stdout).toContain(f.slice(9));
      const r = await inBox(prof(), 'ls /dev/shm; echo end');
      expect(r.stdout).not.toContain(f.slice(9));
      expect(r.stdout).toContain('end');
    } finally {
      rmSync(f, { force: true });
    }
  });

  it('a file of the host /tmp is invisible inside', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const f = join(tmpdir(), `frapto-sbx-hosttmp-${process.pid}`);
    writeFileSync(f, 'x');
    try {
      const r = await inBox(prof(), 'ls /tmp; echo end');
      expect(r.stdout).not.toContain('frapto-sbx-hosttmp');
      expect(r.stdout).toContain('end');
    } finally {
      rmSync(f, { force: true });
    }
  });

  it('a writable path is writable and the same path is not without the bind', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const w = join(base, 'extra');
    mkdirSync(w);
    const yes = await inBox(prof({ writable: [w] }), '(echo a > "$1/f") && echo wrote', [w]);
    expect(yes.stdout).toContain('wrote');
    expect(existsSync(join(w, 'f'))).toBe(true);
    const no = await inBox(prof(), '(echo a > "$1/g") 2>/dev/null && echo wrote || echo blocked', [
      w,
    ]);
    expect(no.stdout).toContain('blocked');
    expect(existsSync(join(w, 'g'))).toBe(false);
  });

  it('what follows -- stays an argument of the command, also when it looks like an option, and the cwd is as asked', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const w = bwrapArgv(
      prof(),
      { file: '/usr/bin/printf', argv: ['%s\n', '--bind', '--unshare-net'], cwd: root },
      existsSync,
    );
    const r = await runProbe(w.file, w.argv, 5000);
    expect(r.stdout).toBe('--bind\n--unshare-net\n');
    const sub = join(root, 'sub');
    mkdirSync(sub);
    const w2 = bwrapArgv(prof(), { file: '/bin/pwd', argv: [], cwd: sub }, existsSync);
    expect((await runProbe(w2.file, w2.argv, 5000)).stdout).toBe(`${sub}\n`);
  });

  it('--new-session: with a controlling terminal outside, there is none inside', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const hasScript = (await runProbe('script', ['--version'], 3000)).exitCode === 0;
    if (!hasScript) return; // util-linux `script` provides the terminal; without it this check cannot run
    const probe = '( : < /dev/tty ) 2>/dev/null && echo HAS-TTY || echo NO-TTY';
    const control = await runProbe('script', ['-qec', `/bin/sh -c '${probe}'`, '/dev/null'], 5000);
    expect(control.stdout).toContain('HAS-TTY'); // the terminal exists outside
    const w = bwrapArgv(prof(), { file: '/bin/sh', argv: ['-c', probe], cwd: root }, existsSync);
    const quoted = [w.file, ...w.argv].map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
    const r = await runProbe('script', ['-qec', quoted, '/dev/null'], 5000);
    expect(r.stdout).toContain('NO-TTY');
  });

  it('SysV shared memory of the host is invisible (--unshare-ipc)', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const mk = await runProbe('ipcmk', ['-M', '1024'], 3000);
    const id = /id:?\s*(\d+)/i.exec(mk.stdout)?.[1];
    if (mk.exitCode !== 0 || id === undefined) return; // no ipcmk (util-linux): the namespace test above still pins it
    try {
      const host = await runProbe('/bin/sh', ['-c', 'cat /proc/sysvipc/shm'], 3000);
      expect(host.stdout).toContain(` ${id} `.replace(/^ /, '').slice(0));
      const r = await inBox(prof(), 'cat /proc/sysvipc/shm');
      expect(r.stdout).not.toMatch(new RegExp(`\\s${id}\\s`));
    } finally {
      await runProbe('ipcrm', ['-m', id], 3000);
    }
  });

  it('C1: a command running as root inside cannot undo the sandbox (caps dropped, /proc/sys read-only)', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    const protect = [join(root, '.git', 'hooks')];
    const script = [
      'grep -q "^CapEff:[[:space:]]*0*$" /proc/self/status && echo CAPS-NONE || echo CAPS-LEFT',
      'mount -o remount,rw / 2>/dev/null && echo REMOUNTED || echo remount-denied',
      'cat /proc/sys/kernel/core_pattern > /proc/sys/kernel/core_pattern 2>/dev/null && echo SYSCTL-WRITTEN || echo sysctl-denied',
      'umount "$1/.git/hooks" 2>/dev/null && echo UMOUNTED || echo umount-denied',
      'echo x > "$2/escape" 2>/dev/null && echo ESCAPED || echo escape-denied',
    ].join('\n');
    const r = await inBox(prof({ protect }), script, [root, outside]);
    expect(r.stdout).toContain('CAPS-NONE');
    expect(r.stdout).toContain('remount-denied');
    expect(r.stdout).toContain('sysctl-denied');
    expect(r.stdout).toContain('umount-denied');
    expect(r.stdout).toContain('escape-denied');
    expect(existsSync(join(outside, 'escape'))).toBe(false);
  });

  it('I1: .git cannot be renamed away to plant a hook', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    const protect = protectOverlays(root, { exists: existsSync, list: (d) => readdirSync(d) });
    expect(protect).toContain(join(root, '.git', 'hooks'));
    const r = await inBox(
      prof({ protect }),
      'cd "$1"; mv .git .gitold 2>/dev/null && echo MOVED || echo mv-denied; echo ok > .git/index && echo index-writable',
      [root],
    );
    expect(r.stdout).toContain('mv-denied');
    expect(r.stdout).toContain('index-writable');
    expect(existsSync(join(root, '.gitold'))).toBe(false);
    expect(existsSync(join(root, '.git', 'hooks'))).toBe(true);
  });

  it('I2: a unix socket in a hidden directory is unreachable; one elsewhere is reachable (a documented limit)', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const hidden = join(base, 'hidden-sock');
    const open = join(base, 'open-sock');
    mkdirSync(hidden);
    mkdirSync(open);
    const net = await import('node:net');
    const serve = (path: string): Promise<import('node:net').Server> =>
      new Promise((res) => {
        const s = net.createServer((c) => c.end('pong')).listen(path, () => res(s));
      });
    const servers = [await serve(join(hidden, 's')), await serve(join(open, 's'))];
    try {
      const client = `const c=require("node:net").connect(process.argv[1]);c.on("data",()=>{console.log("REACHED");c.destroy()});c.on("error",()=>console.log("unreachable"))`;
      const run = (dir: string) =>
        inBox(prof({ hide: [hidden] }), `"$1" -e '${client}' "$2/s"`, [process.execPath, dir]);
      expect((await run(hidden)).stdout.trim()).toBe('unreachable');
      expect((await run(open)).stdout.trim()).toBe('REACHED'); // NOT isolated: only a network namespace + hidden dirs help
    } finally {
      for (const s of servers) s.close();
    }
  });

  it('the self-test is decisive per hardening: without the flag, the check it belongs to fails', async () => {
    if (!usable) return expect(await selfTest('bubblewrap')).toBe(false);
    const without = (drop: (a: string[]) => string[]) => ({
      tmpDir: undefined,
      wrap: (p: SandboxProfile, i: { file: string; argv: readonly string[]; cwd: string }) => {
        const w = bwrapArgv(p, i, existsSync);
        return { file: w.file, argv: drop(w.argv) };
      },
    });
    const cut = (a: string[], flag: string, n: number): string[] => {
      const i = a.indexOf(flag);
      return [...a.slice(0, i), ...a.slice(i + n)];
    };
    const okAll = await selfTestChecks('bubblewrap');
    expect(okAll.ok).toBe(true);
    expect(
      (
        await selfTestChecks(
          'bubblewrap',
          without((a) => cut(a, '--cap-drop', 2)),
        )
      ).capsDropped,
    ).toBe(false);
    expect(
      (
        await selfTestChecks(
          'bubblewrap',
          without((a) => cut(a, '--cap-drop', 2)),
        )
      ).remountBlocked,
    ).toBe(false);
    const ps = await selfTestChecks(
      'bubblewrap',
      without((a) => {
        const i = a.findIndex((x, k) => x === '--ro-bind' && a[k + 1] === '/proc/sys');
        return [...a.slice(0, i), ...a.slice(i + 3)];
      }),
    );
    expect(ps.procSysRo).toBe(false);
    const ov = await selfTestChecks(
      'bubblewrap',
      without((a) => {
        const i = a.findIndex((x, k) => x === '--bind' && a[k + 1]!.endsWith('/.git'));
        return [...a.slice(0, i), ...a.slice(i + 3)];
      }),
    );
    expect(ov.overlayHeld).toBe(false);
    const net = await selfTestChecks('bubblewrap', {
      wrap: (p, i) => bwrapArgv({ ...p, network: true }, i, existsSync),
    });
    expect(net.netCut).toBe(false);
    expect(net.writeInside && net.outsideBlocked).toBe(true);
    expect(net.ok).toBe(false);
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
