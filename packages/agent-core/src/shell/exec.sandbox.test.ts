// SPDX-License-Identifier: Apache-2.0
//
// `execShell` with `sandbox` set, against the REAL bubblewrap (Linux, root, bwrap 0.9.0 is all that was ever run:
// non-root users, macOS and Windows are NOT exercised). When bubblewrap cannot work here, each test checks the
// other thing instead: that the status is honest (`unavailable`). The directories live under /var/tmp because the
// sandbox puts a tmpfs on /tmp.

import { createServer } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ShellSpawnError, execShell, type ExecOptions, type ExecResult } from './exec.js';
import {
  detectSandboxPinned,
  findSandboxTool,
  resolveSandbox,
  selfTest,
  type ResolvedSandbox,
} from './sandbox.js';
import { killAllWith, processesWith, uniqueSleep, waitFor } from './testsupport.js';

const linux = process.platform === 'linux';
const d = describe.skipIf(!linux);

let base: string;
let home: string;
let usable = false;
let bin: string | undefined;
const markers: string[] = [];
const made: string[] = [];

interface Box {
  root: string;
  outside: string;
}
function mkBox(files: Record<string, string> = {}): Box {
  const dir = realpathSync(mkdtempSync(join(base, 'case-')));
  made.push(dir);
  const root = join(dir, 'root');
  const outside = join(dir, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { root, outside };
}
const protectedFiles = {
  '.git/hooks/pre-commit.sample': 'sample\n',
  '.git/config': '[core]\n',
  '.git/index': 'index\n',
  '.frapto/state': 'state\n',
  '.envrc': 'export A=1\n',
};

function resolve(
  root: string,
  config: Partial<{ network: boolean; hide: string[]; writable: string[] }> = {},
): ResolvedSandbox {
  const r = resolveSandbox({
    kind: 'bubblewrap',
    mode: 'required',
    config: { network: false, hide: [], writable: [], ...config },
    root,
    home,
    protectedRoots: [join(home, '.frapto')],
    bin: bin as string,
    exists: existsSync,
    list: (dir) => readdirSync(dir),
  });
  if (!r.ok) throw new Error(`resolve refused: ${r.reason}`);
  return r.resolved;
}

function run(
  command: string,
  box: Box,
  o: Partial<Omit<ExecOptions, 'sandbox'>> & {
    sandbox?: ResolvedSandbox | null;
    config?: Parameters<typeof resolve>[1];
  } = {},
): Promise<ExecResult> {
  const { sandbox, config, ...rest } = o;
  return execShell({
    command,
    cwd: box.root,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home },
    maxCaptureBytes: 100_000,
    ...(sandbox === null ? {} : { sandbox: sandbox ?? resolve(box.root, config) }),
    ...rest,
  });
}

/** True when real bubblewrap works here; else the test asserts the honest alternative and returns false. */
async function ready(): Promise<boolean> {
  if (usable) return true;
  const s = await detectSandboxPinned({
    platform: 'linux',
    which: (n) => findSandboxTool(n),
    selfTest: (k, b) => selfTest(k, { bin: b }),
  });
  expect(s.status.state).toBe('unavailable');
  return false;
}

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-exsbx-')));
  home = join(base, 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'id'), 'PRIVATE KEY\n');
  const det = await detectSandboxPinned({
    platform: 'linux',
    which: (n) => findSandboxTool(n),
    selfTest: (k, b) => selfTest(k, { bin: b }),
  });
  usable = det.status.state === 'active';
  bin = det.bin;
});
afterEach(() => {
  for (const m of markers.splice(0)) killAllWith(m);
});
afterAll(() => {
  for (const m of made.splice(0)) rmSync(m, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

d('execShell inside the sandbox (real bubblewrap, or an honest refusal)', () => {
  it('a write outside the workspace fails inside the sandbox, and nothing is there on the host', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const r = await run(`echo x > '${box.outside}/f' && echo LEAK; echo done`, box);
    expect(r.output).toContain('done');
    expect(r.output).not.toContain('LEAK');
    expect(existsSync(join(box.outside, 'f'))).toBe(false);
    expect(r.sandboxed).toBe(true);
    expect(r.sandboxUnconfirmed).toBe(false);
  });

  it('a write inside the workspace succeeds', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const r = await run('echo hello > made.txt && echo ok', box);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('ok');
    expect(readFileSync(join(box.root, 'made.txt'), 'utf8')).toBe('hello\n');
  });

  it('the command runs in the cwd it was given, below the root', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    mkdirSync(join(box.root, 'sub'));
    const r = await run('pwd', box, { cwd: join(box.root, 'sub') });
    expect(r.output.trim()).toBe(join(box.root, 'sub'));
  });

  it('the exit code of the command is the exit code of the call', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    expect((await run('exit 7', box)).exitCode).toBe(7);
    expect((await run('true', box)).exitCode).toBe(0);
  });

  it('a symlink inside the workspace to the outside cannot be written through', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    symlinkSync(box.outside, join(box.root, 'link'));
    const r = await run('echo x > link/f && echo LEAK; echo done', box);
    expect(r.output).toContain('done');
    expect(r.output).not.toContain('LEAK');
    expect(existsSync(join(box.outside, 'f'))).toBe(false);
  });

  it('...but when the link target is configured writable it can (the rule is pinned)', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    symlinkSync(box.outside, join(box.root, 'link'));
    const r = await run('echo x > link/f && echo wrote', box, {
      config: { writable: [box.outside] },
    });
    expect(r.output).toContain('wrote');
    expect(readFileSync(join(box.outside, 'f'), 'utf8')).toBe('x\n');
  });

  it('.git/hooks, .git/config, .frapto and .envrc cannot be written inside the sandbox', async () => {
    if (!(await ready())) return;
    const box = mkBox(protectedFiles);
    const r = await run(
      [
        'echo evil > .git/hooks/pre-commit 2>&1',
        'echo evil >> .git/config 2>&1',
        'echo evil > .frapto/new 2>&1',
        'echo evil >> .envrc 2>&1',
        'rm .envrc 2>&1',
        'echo fine >> .git/index',
      ].join('; '),
      box,
    );
    expect(r.output.match(/Read-only file system/g)?.length).toBeGreaterThanOrEqual(4);
    expect(r.output).toMatch(/rm: .*\.envrc.*(busy|Read-only)/);
    expect(readFileSync(join(box.root, '.git/config'), 'utf8')).toBe('[core]\n');
    expect(readFileSync(join(box.root, '.envrc'), 'utf8')).toBe('export A=1\n');
    expect(existsSync(join(box.root, '.git/hooks/pre-commit'))).toBe(false);
    expect(existsSync(join(box.root, '.frapto/new'))).toBe(false);
    // the rest of .git stays usable
    expect(readFileSync(join(box.root, '.git/index'), 'utf8')).toBe('index\nfine\n');
  });

  it('renaming .git away does not get around the protection', async () => {
    if (!(await ready())) return;
    const box = mkBox(protectedFiles);
    const r = await run('mv .git .g 2>&1; echo END', box);
    expect(r.output).toContain('END');
    expect(existsSync(join(box.root, '.git/hooks'))).toBe(true);
    expect(existsSync(join(box.root, '.g'))).toBe(false);
  });

  it('a protected path created AFTER the sandbox was resolved is protected at the next call', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const sb = resolve(box.root);
    writeFileSync(join(box.root, '.env.local'), 'A=1\n');
    const r = await run('echo B=2 >> .env.local 2>&1; echo END', box, { sandbox: sb });
    expect(r.output).toContain('Read-only file system');
    expect(readFileSync(join(box.root, '.env.local'), 'utf8')).toBe('A=1\n');
  });

  it('a protected path that does not exist can still be created inside the sandbox (documented limit)', async () => {
    if (!(await ready())) return;
    const box = mkBox({ '.git/config': '[core]\n' }); // no .envrc, no .frapto, no hooks dir
    const r = await run(
      'echo x > .envrc && mkdir -p .frapto && echo y > .frapto/f && echo created',
      box,
    );
    expect(r.output).toContain('created');
    expect(readFileSync(join(box.root, '.envrc'), 'utf8')).toBe('x\n');
  });

  it('a unix socket under /run is not reachable inside the sandbox', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const sock = `/run/frapto-sbx-${process.pid}.sock`;
    const server = createServer((c) => c.end('HOST-SOCKET\n'));
    let listening = false;
    try {
      await new Promise<void>((res, rej) => {
        server.once('error', rej);
        server.listen(sock, () => res());
      });
      listening = true;
    } catch {
      /* /run is not writable here: only the emptiness can be checked */
    }
    try {
      if (listening) {
        const probe =
          "const s=require('net').connect(process.argv[1]);" +
          "s.on('data',d=>{process.stdout.write(String(d));process.exit(0)});" +
          "s.on('error',()=>{process.stdout.write('NOCONNECT\\n');process.exit(0)})";
        const r = await run(`'${process.execPath}' -e "${probe}" ${sock}`, box);
        expect(r.output).toContain('NOCONNECT');
        expect(r.output).not.toContain('HOST-SOCKET');
      } else {
        const r = await run('ls -A /run | wc -l', box);
        expect(r.output.trim()).toBe('0');
      }
    } finally {
      server.close();
      rmSync(sock, { force: true });
    }
  });

  it('network is cut with network=false: only the loopback is left', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const r = await run("tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '", box);
    expect(r.output.trim().split('\n')).toEqual(['lo']);
  });

  it('with network=true the cut is not claimed: the host interfaces are visible', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const script = "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' ' | sort";
    const inside = await run(script, box, { config: { network: true } });
    const host = await run(script, box, { sandbox: null });
    expect(inside.output).toBe(host.output);
    expect(resolve(box.root, { network: true }).profile.network).toBe(true);
  });

  it('the hidden paths are empty inside', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const r = await run(
      `ls -A '${home}/.ssh' | wc -l; cat '${home}/.ssh/id' 2>&1 | head -c 50`,
      box,
    );
    expect(r.output).toMatch(/^0\n/);
    expect(r.output).not.toContain('PRIVATE KEY');
    expect(readFileSync(join(home, '.ssh', 'id'), 'utf8')).toBe('PRIVATE KEY\n'); // the host is untouched
  });

  it('FRAPTO_CHILD_MARK is in the sandboxed command environment', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const mark = '0123456789abcdef0123456789abcdef';
    const r = await run('printenv FRAPTO_CHILD_MARK', box, { childMark: mark });
    expect(r.output.trim()).toBe(mark);
    const none = await run('printenv FRAPTO_CHILD_MARK; echo end', box, {
      env: { PATH: '/usr/bin:/bin', FRAPTO_CHILD_MARK: 'ffffffffffffffffffffffff' },
    });
    expect(none.output.trim()).toBe('end'); // the caller's environment cannot set the mark
  });

  it('a timeout still ends the command and leaves no process', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const r = await run(`${sleep} & ${sleep}; echo never`, box, {
      timeoutMs: 400,
      termGraceMs: 200,
    });
    expect(r.timedOut).toBe(true);
    expect(r.output).not.toContain('never');
    expect(r.survivors).toEqual([]);
    expect(await waitFor(() => processesWith(marker).length === 0, 4000)).toBe(true);
  });

  it('a command that ignores SIGTERM is still ended (the existing SIGKILL step works through bwrap)', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const r = await run(`trap '' TERM; while :; do ${sleep}; done`, box, {
      timeoutMs: 400,
      termGraceMs: 300,
    });
    expect(r.timedOut).toBe(true);
    expect(r.survivors).toEqual([]);
    expect(await waitFor(() => processesWith(marker).length === 0, 4000)).toBe(true);
  });

  it('an abort still ends the command', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const ac = new AbortController();
    const p = run(`${sleep}`, box, { signal: ac.signal, termGraceMs: 200 });
    expect(await waitFor(() => processesWith(marker).length > 0, 4000)).toBe(true);
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(await waitFor(() => processesWith(marker).length === 0, 4000)).toBe(true);
  });

  it('a process left in the background is ended with the command', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const { marker, sleep } = uniqueSleep();
    markers.push(marker);
    const r = await run(`${sleep} & echo started`, box);
    expect(r.output).toContain('started');
    expect(r.survivors).toEqual([]);
    expect(await waitFor(() => processesWith(marker).length === 0, 4000)).toBe(true);
  });

  it('the per-call temp directory is private, writable as /tmp, and removed after the call', async () => {
    if (!(await ready())) return;
    const box = mkBox();
    const tmpParent = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-exsbx-tmp-')));
    made.push(tmpParent);
    const was = process.env['TMPDIR'];
    process.env['TMPDIR'] = tmpParent;
    try {
      writeFileSync(join(tmpParent, 'host-file'), 'h');
      const r = await run('echo t > /tmp/inside && ls /tmp && echo wrote', box);
      expect(r.output).toContain('wrote');
      expect(r.output).toContain('inside');
      expect(r.output).not.toContain('host-file'); // the host's /tmp is not what the command sees
      expect(readdirSync(tmpParent)).toEqual(['host-file']); // nothing of the call is left
      await run('echo t > /tmp/x', box, { timeoutMs: 200 });
      expect(readdirSync(tmpParent)).toEqual(['host-file']);
      const t = await run('sleep 30', box, { timeoutMs: 200, termGraceMs: 100 });
      expect(t.timedOut).toBe(true);
      expect(readdirSync(tmpParent)).toEqual(['host-file']); // also after a timeout
    } finally {
      if (was === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = was;
    }
  });

  it('a wrapper that cannot be built rejects the call and still removes the temp directory', async () => {
    const tmpParent = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-exsbx-tmp-')));
    made.push(tmpParent);
    const was = process.env['TMPDIR'];
    process.env['TMPDIR'] = tmpParent;
    try {
      const box = mkBox();
      const broken = {
        kind: 'bubblewrap',
        mode: 'required',
        bin: '/usr/bin/bwrap',
        profile: { root: box.root, writable: [], hide: [], protect: [], network: false },
        wrap: () => {
          throw new Error('cannot build');
        },
      } as ResolvedSandbox;
      await expect(run('echo hi', box, { sandbox: broken })).rejects.toBeInstanceOf(
        ShellSpawnError,
      );
      expect(readdirSync(tmpParent)).toEqual([]);
    } finally {
      if (was === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = was;
    }
  });

  it('never falls back to running plain: a sandbox tool that cannot start rejects and nothing runs', async () => {
    const box = mkBox();
    const r = resolveSandbox({
      kind: 'bubblewrap',
      mode: 'required',
      config: { network: false, hide: [], writable: [] },
      root: box.root,
      home,
      protectedRoots: [],
      bin: '/nonexistent-frapto-dir/bwrap',
      exists: existsSync,
      list: (x) => readdirSync(x),
    });
    if (!r.ok) throw new Error('unexpected');
    await expect(
      run(`echo ran > '${box.outside}/ran'`, box, { sandbox: r.resolved }),
    ).rejects.toBeInstanceOf(ShellSpawnError);
    expect(existsSync(join(box.outside, 'ran'))).toBe(false);
  });

  it('without `sandbox` the command is not wrapped (as before) and the result says so', async () => {
    const box = mkBox();
    const r = await run(`echo x > '${box.outside}/f'; echo done`, box, { sandbox: null });
    expect(r.sandboxed).toBe(false);
    expect(r.sandboxUnconfirmed).toBe(false);
    expect(readFileSync(join(box.outside, 'f'), 'utf8')).toBe('x\n');
  });
});

// The orphan that bubblewrap can leave (the init of its pid namespace, in a session of its own, ignoring SIGTERM, left
// without a parent when the first bwrap is ended too early) is imitated by a fake wrapper, so this runs without
// bubblewrap and does not depend on timing.
describe.skipIf(!linux)('a process of the sandbox that left the command', () => {
  const fake = (marker: string, withTmpArg: boolean) => ({
    wrap: (tmp: string, inner: { file: string; argv: readonly string[]; cwd: string }) => ({
      file: '/bin/sh',
      argv: [
        '-c',
        // a session of its own, SIGTERM ignored, started in the background; then the "wrapper" itself waits
        `setsid -f /bin/sh -c 'trap "" TERM; while :; do sleep ${marker}; done' sh ${withTmpArg ? '"$1"' : 'unrelated'}; echo up; ${'"$2"'} "$3" "$4" "$5"`,
        'sh',
        tmp,
        inner.file,
        ...inner.argv,
      ],
    }),
  });

  it('is ended with the command when its argv carries the call directory', async () => {
    const box = mkBox();
    const { marker } = uniqueSleep();
    markers.push(marker);
    const ac = new AbortController();
    const p = run('sleep 30', box, {
      sandbox: fake(marker, true) as never,
      signal: ac.signal,
      termGraceMs: 200,
    });
    expect(await waitFor(() => processesWith(`sleep ${marker}`).length > 0, 4000)).toBe(true);
    ac.abort();
    const r = await p;
    expect(r.aborted).toBe(true);
    expect(r.survivors).toEqual([]);
    expect(await waitFor(() => processesWith(`sleep ${marker}`).length === 0, 4000)).toBe(true);
  });

  it('is left alone when its argv does not carry the call directory (no guessing)', async () => {
    const box = mkBox();
    const { marker } = uniqueSleep();
    markers.push(marker);
    const ac = new AbortController();
    const p = run('sleep 30', box, {
      sandbox: fake(marker, false) as never,
      signal: ac.signal,
      termGraceMs: 200,
    });
    // Abort only once the background shell has LEFT the wrapper (its parent is no longer the wrapper): while it is
    // still a child of the wrapper the descendant walk rightly ends it, and the test would race `setsid -f`.
    const reparented = (): boolean => {
      const bg = processesWith(marker).find((x) => x.cmdline.startsWith('/bin/sh -c trap'));
      if (bg === undefined) return false;
      let ppid: number;
      try {
        const stat = readFileSync(`/proc/${bg.pid}/stat`, 'latin1');
        ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      } catch {
        return false;
      }
      try {
        const parent = readFileSync(`/proc/${ppid}/cmdline`, 'utf8').replaceAll('\0', ' ');
        return !parent.startsWith('/bin/sh -c setsid');
      } catch {
        return true; // the parent is gone already: that is "left the wrapper" too
      }
    };
    expect(await waitFor(reparented, 8000)).toBe(true);
    ac.abort();
    await p;
    expect(processesWith(`sleep ${marker}`).length).toBeGreaterThan(0);
    killAllWith(marker); // the test's own cleanup
    expect(await waitFor(() => processesWith(marker).length === 0, 4000)).toBe(true);
  });
});
