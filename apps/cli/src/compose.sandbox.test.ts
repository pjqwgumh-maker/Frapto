// SPDX-License-Identifier: Apache-2.0
//
// compose and the shell sandbox: detection runs ONCE at start (and not at all when the mode is off), its status is what
// the session says about the sandbox, the plan reaches the tool context, and a command through the composed tool
// really is confined (real bubblewrap, Linux root, bwrap 0.9.0 only; elsewhere the status must be `unavailable`).
import {
  runCommandTool,
  type Approver,
  type SandboxStatus,
  type ToolContext,
} from '@frapto/agent-core';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose, type ComposeOptions, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };

let h: Harness;
const live: Runtime[] = [];
const dirs: string[] = [];
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  await h.cleanup();
});

function config(text: string): void {
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}

async function build(over: Partial<ComposeOptions> = {}): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ noSession: true }),
    env: h.env,
    cwd: h.workspace,
    version: '9.8.7',
    approver: approveAll,
    home: h.userHome,
    ...over,
  });
  live.push(rt);
  return rt;
}

const none: SandboxStatus = { state: 'unavailable', reason: 'tool_missing' };
function counting(status: SandboxStatus, bin: string | undefined = undefined) {
  const calls = { n: 0 };
  return {
    calls,
    sandbox: {
      detect: () => {
        calls.n++;
        return Promise.resolve({ status, bin });
      },
    },
  };
}

async function runIn(rt: Runtime, command: string) {
  // what the loop adds to the session's context for each call
  const ctx = {
    ...rt.deps.context,
    signal: new AbortController().signal,
    turn: 1,
    toolCallId: 'call_cmp',
  } as ToolContext;
  return runCommandTool.run(runCommandTool.parse({ command }), ctx);
}

describe('compose: the sandbox', () => {
  it('detectSandbox runs once at start and its status is what the session reports', async () => {
    config('[sandbox]\nmode = "auto"\n');
    const c = counting(none);
    const rt = await build(c);
    expect(c.calls.n).toBe(1);
    expect(rt.sandbox).toEqual({ status: none, mode: 'auto' });
    expect(rt.deps.context.sandbox).toEqual({ status: none, mode: 'auto' });
    // many commands later it is still the one detection, and the answer is still "without a sandbox"
    for (let i = 0; i < 3; i++) {
      const r = await runIn(rt, `echo run${i}`);
      expect(r.content).toContain(`run${i}`);
      expect(r.content).toMatch(/ran WITHOUT a sandbox \(tool_missing\)/);
    }
    expect(c.calls.n).toBe(1);
    expect(rt.warnings.join('\n')).toMatch(/sandbox/i);
  });

  it('mode off never runs the self-test and says off', async () => {
    for (const text of ['', '[sandbox]\nmode = "off"\n']) {
      config(text);
      const c = counting(
        { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
        '/usr/bin/bwrap',
      );
      const rt = await build(c);
      expect(c.calls.n).toBe(0);
      expect(rt.sandbox).toEqual({ status: { state: 'off' }, mode: 'off' });
      expect(rt.deps.context.sandbox?.resolved).toBeUndefined();
      const r = await runIn(rt, 'echo plain');
      expect(r.content).not.toMatch(/sandbox/i);
    }
  });

  it('required with no sandbox: the tool refuses and no command runs', async () => {
    config('[sandbox]\nmode = "required"\n');
    const c = counting({ state: 'unavailable', reason: 'self_test_failed' });
    const rt = await build(c);
    expect(rt.sandbox.mode).toBe('required');
    const r = await runIn(rt, `touch ${join(h.workspace, 'proof')}`);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('self_test_failed');
    expect(existsSync(join(h.workspace, 'proof'))).toBe(false);
  });

  it('a workspace that is the home directory gets "none (profile_refused)", not a sandbox', async () => {
    config('[sandbox]\nmode = "auto"\n');
    const c = counting(
      { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
      '/usr/bin/bwrap',
    );
    const rt = await build({ ...c, cwd: h.userHome });
    expect(rt.sandbox.status).toEqual({ state: 'unavailable', reason: 'profile_refused' });
    expect(rt.deps.context.sandbox?.resolved).toBeUndefined();
  });

  it('real: with mode auto a command through the composed tool cannot write outside the workspace', async () => {
    config('[sandbox]\nmode = "auto"\n');
    // /var/tmp: the sandbox puts a tmpfs on /tmp
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpsbx-')));
    dirs.push(base);
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    writeFileSync(join(ws, '.envrc'), 'export A=1\n');
    const rt = await build({ cwd: ws });
    if (rt.sandbox.status.state !== 'active') {
      expect(rt.sandbox.status.state).toBe('unavailable');
      return;
    }
    expect(rt.deps.context.sandbox?.resolved).toBeDefined();
    const r = await runIn(
      rt,
      `echo in > inside; echo out > ${join(outside, 'x')}; echo "o=$?"; echo y > .envrc; echo "e=$?"`,
    );
    expect(existsSync(join(outside, 'x'))).toBe(false);
    expect(existsSync(join(ws, 'inside'))).toBe(true);
    expect(r.content).toMatch(/o=[1-9]/);
    expect(r.content).toMatch(/e=[1-9]/);
    expect(r.content).toMatch(/ran inside the bubblewrap sandbox/);
  });

  // ---- what compose feeds the sandbox: dropping any of these inputs must be noticed

  /** A session whose Frapto home, user home and workspace are all under /var/tmp (the sandbox puts a tmpfs on /tmp). */
  async function realSession(toml: string, extraFiles: (b: string) => void = () => undefined) {
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmpwire-')));
    dirs.push(base);
    const fh = join(base, 'fh');
    const ws = join(base, 'ws');
    const home = join(base, 'home');
    for (const d of [fh, ws, home, join(fh, 'config'), join(fh, 'data')])
      mkdirSync(d, { recursive: true, mode: 0o700 });
    h.relay.writeDiscovery(fh);
    writeFileSync(join(fh, 'config', 'cli.toml'), toml, { mode: 0o600 });
    writeFileSync(join(fh, 'data', 'marker'), 'DATA-MARK\n');
    extraFiles(base);
    const rt = await build({
      cwd: ws,
      home,
      env: { FRAPTO_HOME: fh, LANG: 'en_US.UTF-8' },
    });
    return { rt, base, fh, ws, home };
  }

  it('real: the Frapto config, data and run directories (relay.json) are not readable inside', async () => {
    const { rt, fh } = await realSession('[sandbox]\nmode = "auto"\n');
    if (rt.sandbox.status.state !== 'active') return;
    expect(existsSync(join(fh, 'run', 'relay.json'))).toBe(true);
    const r = await runIn(
      rt,
      `cat ${join(fh, 'run', 'relay.json')} ${join(fh, 'config', 'cli.toml')} ${join(fh, 'data', 'marker')} 2>&1; ls ${fh}/run ${fh}/config ${fh}/data 2>&1; echo end`,
    );
    expect(r.content).toContain('end');
    expect(r.content).not.toMatch(/frl_|baseUrl|DATA-MARK|mode = "auto"/);
    expect(readFileSync(join(fh, 'data', 'marker'), 'utf8')).toBe('DATA-MARK\n');
  });

  it('real: [sandbox] hide hides a file, [sandbox] writable can be written', async () => {
    let hidden = '';
    let open = '';
    const { rt } = await realSession('', (b) => {
      hidden = join(b, 'hidden-file');
      open = join(b, 'open-dir');
      writeFileSync(hidden, 'HIDDEN-CONTENT\n');
      mkdirSync(open);
    });
    // the config needs the paths: rewrite and recompose
    rt.dispose();
    const base = join(hidden, '..');
    writeFileSync(
      join(base, 'fh', 'config', 'cli.toml'),
      `[sandbox]\nmode = "required"\nhide = [${JSON.stringify(hidden)}]\nwritable = [${JSON.stringify(open)}]\n`,
      { mode: 0o600 },
    );
    const rt2 = await build({
      cwd: join(base, 'ws'),
      home: join(base, 'home'),
      env: { FRAPTO_HOME: join(base, 'fh'), LANG: 'en_US.UTF-8' },
    });
    if (rt2.sandbox.status.state !== 'active') return;
    const r = await runIn(rt2, `cat ${hidden}; echo w > ${join(open, 'f')}; echo "rc=$?"`);
    expect(r.content).not.toContain('HIDDEN-CONTENT');
    expect(r.content).toContain('rc=0');
    expect(readFileSync(join(open, 'f'), 'utf8')).toBe('w\n');
    expect(readFileSync(hidden, 'utf8')).toBe('HIDDEN-CONTENT\n');
  });

  it('real: a [paths] protected file of the workspace is read-only inside', async () => {
    let base = '';
    const { rt } = await realSession('', (b) => {
      base = b;
    });
    rt.dispose();
    const prot = join(base, 'ws', 'prot.txt');
    writeFileSync(prot, 'ORIGINAL\n');
    writeFileSync(
      join(base, 'fh', 'config', 'cli.toml'),
      `[sandbox]\nmode = "required"\n[paths]\nprotected = [${JSON.stringify(prot)}]\n`,
      { mode: 0o600 },
    );
    const rt2 = await build({
      cwd: join(base, 'ws'),
      home: join(base, 'home'),
      env: { FRAPTO_HOME: join(base, 'fh'), LANG: 'en_US.UTF-8' },
    });
    if (rt2.sandbox.status.state !== 'active') return;
    const r = await runIn(
      rt2,
      `echo CHANGED > ${prot}; echo "rc=$?"; echo ok > ${join(base, 'ws', 'free.txt')}; echo "free=$?"`,
    );
    expect(r.content).toMatch(/rc=[1-9]/);
    expect(r.content).toContain('free=0');
    expect(readFileSync(prot, 'utf8')).toBe('ORIGINAL\n');
  });

  it('real: the credentials of the user home (a directory and files) are hidden', async () => {
    const { rt, home } = await realSession('[sandbox]\nmode = "auto"\n', (b) => {
      mkdirSync(join(b, 'home', '.ssh'));
      writeFileSync(join(b, 'home', '.ssh', 'id'), 'KEY\n');
      writeFileSync(join(b, 'home', '.netrc'), 'machine x password PW\n');
    });
    if (rt.sandbox.status.state !== 'active') return;
    const r = await runIn(rt, `cat ${home}/.ssh/id ${home}/.netrc 2>&1; echo end`);
    expect(r.content).toContain('end');
    expect(r.content).not.toMatch(/KEY|PW/);
    expect(r.content).toMatch(/ran inside the bubblewrap sandbox/);
  });

  const activeDetect = counting(
    { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
    '/usr/bin/bwrap',
  );

  it('the passwd home directory counts as a home even when $HOME differs', async () => {
    const passwdHome = userInfo().homedir;
    if (passwdHome === h.userHome || !existsSync(passwdHome)) return;
    config('[sandbox]\nmode = "auto"\n');
    const rt = await build({ ...activeDetect, cwd: passwdHome });
    expect(rt.sandbox.status).toEqual({ state: 'unavailable', reason: 'profile_refused' });
  });

  it('a home given as a symlink is compared by its real path', async () => {
    const base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-cmplink-')));
    dirs.push(base);
    const real = join(base, 'realhome');
    mkdirSync(real);
    const link = join(base, 'linkhome');
    symlinkSync(real, link);
    config('[sandbox]\nmode = "auto"\n');
    const rt = await build({ ...activeDetect, cwd: real, home: link });
    expect(rt.sandbox.status).toEqual({ state: 'unavailable', reason: 'profile_refused' });
  });
});
