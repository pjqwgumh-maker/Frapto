// SPDX-License-Identifier: Apache-2.0
//
// run_command with `ctx.sandbox`: what the mode means, what the person approving sees, what the model is told, and
// that a real command through the tool really runs inside bubblewrap (Linux, root, bwrap 0.9.0 is all that was ever
// run). Where bubblewrap cannot work here the real-process tests check the honest alternative (`unavailable`).
// Directories live under /var/tmp because the sandbox puts a tmpfs on /tmp.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveDirs } from '@frapto/relay-client';
import { DEFAULT_LIMITS } from '../limits.js';
import { detectSandboxPinned, findSandboxTool, planSandbox, selfTest } from '../shell/sandbox.js';
import { killAllWith, processesWith, uniqueSleep } from '../shell/testsupport.js';
import type { SandboxPlan } from '../shell/sandbox.js';
import type { SandboxStatus, ToolContext } from '../types.js';
import { Workspace } from '../workspace.js';
import { runCommandTool } from './runCommand.js';
import { describeAndRun, recordingCheckpoint } from './testbox.js';

const linux = process.platform === 'linux';
const d = describe.skipIf(!linux);

let base: string;
let detected: { status: SandboxStatus; bin: string | undefined };
const usable = (): boolean => detected.status.state === 'active';
const made: string[] = [];
const markers: string[] = [];

interface Box {
  proj: string;
  outside: string;
  home: string;
  fh: string;
}
function mkBox(files: Record<string, string> = {}): Box {
  const dir = realpathSync(mkdtempSync(join(base, 'case-')));
  made.push(dir);
  const b = { proj: join(dir, 'proj'), outside: join(dir, 'outside'), home: join(dir, 'home') };
  for (const p of [b.proj, b.outside, b.home]) mkdirSync(p);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(b.proj, name, '..'), { recursive: true });
    writeFileSync(join(b.proj, name), text);
  }
  return { ...b, fh: join(b.proj, 'fh') };
}

function planFor(
  b: Box,
  mode: 'off' | 'auto' | 'required',
  det: { status: SandboxStatus; bin: string | undefined } = detected,
  root: string = b.proj,
): SandboxPlan {
  return planSandbox({
    mode,
    detected: det,
    config: { network: false, hide: [], writable: [] },
    root,
    home: b.home,
    protectedRoots: [],
    exists: existsSync,
    list: (p) => readdirSync(p),
  });
}

/** What compose builds from a plan (a plan of use 'refuse' or 'plain' has no `resolved`). */
function sandboxOf(
  plan: SandboxPlan,
  mode: 'off' | 'auto' | 'required',
): NonNullable<ToolContext['sandbox']> {
  return {
    status: plan.status,
    mode,
    ...(plan.use === 'sandbox' ? { resolved: plan.sandbox } : {}),
  };
}

async function ctxOf(
  b: Box,
  sandbox: ToolContext['sandbox'],
  extra: Partial<ToolContext> = {},
): Promise<ToolContext> {
  const workspace = await Workspace.open(b.proj, {
    dirs: resolveDirs({ FRAPTO_HOME: b.fh }, process.platform, b.home),
    home: b.home,
    env: {},
  });
  return {
    workspace,
    signal: new AbortController().signal,
    cwd: b.proj,
    checkpoint: recordingCheckpoint([]),
    limits: { ...DEFAULT_LIMITS, shellMaxTimeoutMs: 20_000, shellDefaultTimeoutMs: 15_000 },
    env: { passthrough: [] },
    turn: 1,
    toolCallId: 'call_sbx',
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...extra,
  };
}

const unavailable = (
  reason: 'tool_missing' | 'self_test_failed' | 'profile_refused' | 'unsupported_os',
) => ({ state: 'unavailable', reason }) as const;

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-rcsbx-')));
  detected = await detectSandboxPinned({
    platform: process.platform,
    which: (n) => findSandboxTool(n),
    selfTest: (k, bin) => selfTest(k, { bin }),
  });
});
afterEach(() => {
  for (const m of markers.splice(0)) killAllWith(m);
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

d('run_command: what the mode means when no sandbox can be had', () => {
  it('auto with no sandbox runs and says so (the approval line and the footer)', async () => {
    const b = mkBox();
    const sb = { status: unavailable('tool_missing'), mode: 'auto' as const };
    const { summary, result } = await describeAndRun(
      runCommandTool,
      { command: 'echo hello > made.txt; echo done' },
      await ctxOf(b, sb),
    );
    expect(summary.summary.split('\n').at(-1)).toBe('sandbox: none (tool_missing)');
    expect(result.isError).toBe(false);
    expect(result.content).toContain('done');
    expect(result.content).toMatch(/ran WITHOUT a sandbox \(tool_missing\)/);
    expect(existsSync(join(b.proj, 'made.txt'))).toBe(true);
  });

  it('required with no sandbox refuses to run: no child process, nothing written, no checkpoint note', async () => {
    const b = mkBox();
    const m = uniqueSleep();
    markers.push(m.marker);
    const notes: string[] = [];
    const sb = { status: unavailable('self_test_failed'), mode: 'required' as const };
    const ctx = await ctxOf(b, sb, {
      checkpoint: recordingCheckpoint([], { noteShell: () => notes.push('shell') }),
    });
    const { summary, result } = await describeAndRun(
      runCommandTool,
      { command: `touch proof; ${m.sleep}` },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toBe(
      'the command was not run: a sandbox is required but is not available (reason: self_test_failed)',
    );
    expect(existsSync(join(b.proj, 'proof'))).toBe(false);
    expect(processesWith(m.marker)).toEqual([]);
    expect(notes).toEqual([]);
    expect(summary.summary.split('\n').at(-1)).toMatch(/^sandbox: none \(self_test_failed\)/);
    expect(summary.summary.split('\n').at(-1)).toMatch(/required/);
  });

  it('a refused profile is reported as none under auto and refuses under required', async () => {
    // the workspace is the user's home directory: the profile is refused (a sandbox there would hide the work)
    const b = mkBox();
    const fake = {
      status: { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false } as const,
      bin: '/usr/bin/bwrap',
    };
    const auto = planFor(b, 'auto', fake, b.home);
    expect(auto).toMatchObject({ use: 'plain', status: unavailable('profile_refused') });
    const req = planFor(b, 'required', fake, b.home);
    expect(req.use).toBe('refuse');

    const ctxA = await ctxOf(b, sandboxOf(auto, 'auto'));
    const a = await describeAndRun(runCommandTool, { command: 'echo ok' }, ctxA);
    expect(a.summary.summary.split('\n').at(-1)).toBe('sandbox: none (profile_refused)');
    expect(a.result.isError).toBe(false);
    expect(a.result.content).toMatch(/ran WITHOUT a sandbox \(profile_refused\)/);

    const ctxR = await ctxOf(b, sandboxOf(req, 'required'));
    const r = await describeAndRun(runCommandTool, { command: 'touch proof' }, ctxR);
    expect(r.result.isError).toBe(true);
    expect(r.result.content).toContain('profile_refused');
    expect(existsSync(join(b.proj, 'proof'))).toBe(false);
  });

  it('off changes nothing: the output equals the output with no sandbox context, and nothing is wrapped', async () => {
    const b = mkBox();
    const cmd = { command: 'echo same; echo e >&2; exit 3' };
    const plain = await describeAndRun(runCommandTool, cmd, await ctxOf(b, undefined));
    const off = await describeAndRun(
      runCommandTool,
      cmd,
      await ctxOf(b, { status: { state: 'off' }, mode: 'off' }),
    );
    expect(off.result).toEqual(plain.result);
    expect(plain.summary.summary).not.toContain('sandbox');
    expect(off.summary.summary.split('\n').at(-1)).toBe('sandbox: off');
    expect(off.summary.summary.split('\n')[0]).toBe(plain.summary.summary);
    // not wrapped: a write outside the workspace works
    const o = await describeAndRun(
      runCommandTool,
      { command: `echo x > ${join(b.outside, 'free')}` },
      await ctxOf(b, { status: { state: 'off' }, mode: 'off' }),
    );
    expect(o.result.isError).toBe(false);
    expect(existsSync(join(b.outside, 'free'))).toBe(true);
    expect(o.result.content).not.toMatch(/sandbox/i);
  });
});

d('run_command: the approval line and the footer tell the truth', () => {
  it('the approval screen shows the sandbox line, last, for each status', async () => {
    const b = mkBox();
    const line = async (sb: ToolContext['sandbox']): Promise<string> => {
      const ctx = await ctxOf(b, sb);
      const s = await runCommandTool.describe({ command: 'ls' }, ctx);
      return s.summary.split('\n').at(-1) as string;
    };
    const active = (network: boolean): SandboxStatus => ({
      state: 'active',
      kind: 'bubblewrap',
      network,
      unixSockets: false,
    });
    const through = (network: boolean): ToolContext['sandbox'] =>
      sandboxOf(planFor(b, 'auto', { status: active(network), bin: '/usr/bin/bwrap' }), 'auto');
    expect(await line(through(true))).toBe(
      'sandbox: bubblewrap, network off, host unix sockets outside /run and /tmp may stay reachable',
    );
    expect(await line(through(false))).toBe('sandbox: bubblewrap, network not blocked');
    // a claim of `active` with nothing to run through is not repeated as a sandbox
    expect(await line({ status: active(true), mode: 'auto' })).toBe('sandbox: none (not_in_use)');
    expect(await line({ status: unavailable('unsupported_os'), mode: 'auto' })).toBe(
      'sandbox: none (unsupported_os)',
    );
    expect(await line({ status: { state: 'off' }, mode: 'off' })).toBe('sandbox: off');
  });

  it('the footer never says sandboxed when the sandbox was not used', async () => {
    const b = mkBox();
    // a context that CLAIMS active but carries nothing to run through: the command runs plain, and says so
    const sb = {
      status: { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false } as const,
      mode: 'auto' as const,
    };
    const { result } = await describeAndRun(
      runCommandTool,
      { command: 'echo hi' },
      await ctxOf(b, sb),
    );
    expect(result.content).toContain('hi');
    expect(result.content).toMatch(/ran WITHOUT a sandbox/);
    expect(result.content).not.toMatch(/inside the (bubblewrap )?sandbox/);
  });

  it('a sandbox that cannot be started is an error, never a plain run of the command', async () => {
    const b = mkBox();
    // the pinned tool vanished after detection (bwrap removed while the session runs)
    const plan = planFor(b, 'auto', {
      status: { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
      bin: join(b.outside, 'no-such-bwrap'),
    });
    expect(plan.use).toBe('sandbox');
    const { result } = await describeAndRun(
      runCommandTool,
      { command: 'touch proof' },
      await ctxOf(b, sandboxOf(plan, 'auto')),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^the command was not run: /);
    expect(result.content).not.toMatch(/ran WITHOUT/);
    expect(existsSync(join(b.proj, 'proof'))).toBe(false);
  });
});

d('run_command through the real bubblewrap', () => {
  const protectedFiles = {
    '.git/hooks/pre-commit.sample': 'sample\n',
    '.git/config': '[core]\n',
    '.envrc': 'export A=1\n',
  };

  it('auto: the command runs inside the sandbox and a write outside the workspace fails', async () => {
    const b = mkBox();
    const plan = planFor(b, 'auto');
    if (!usable()) {
      expect(plan.status.state).toBe('unavailable');
      return;
    }
    const ctx = await ctxOf(b, sandboxOf(plan, 'auto'));
    const outFile = join(b.outside, 'escape');
    const { summary, result } = await describeAndRun(
      runCommandTool,
      {
        command: `echo in > inside.txt; echo out > ${outFile}; echo "exit=$?"; cat /proc/self/status | grep ^CapEff`,
      },
      ctx,
    );
    expect(summary.summary.split('\n').at(-1)).toMatch(
      /^sandbox: bubblewrap, network off, host unix sockets outside \/run and \/tmp may stay reachable$/,
    );
    expect(existsSync(outFile)).toBe(false);
    expect(readFileSync(join(b.proj, 'inside.txt'), 'utf8')).toBe('in\n');
    expect(result.content).toMatch(/exit=[1-9]/);
    expect(result.content).toMatch(/CapEff:\s+0+$/m);
    expect(result.content).toMatch(/ran inside the bubblewrap sandbox/);
    expect(result.content).toMatch(
      /network is cut, but host unix sockets outside \/run and \/tmp may stay reachable/,
    );
    expect(result.content).not.toMatch(/WITHOUT/);
  });

  it('required with a working sandbox runs it sandboxed', async () => {
    const b = mkBox();
    const plan = planFor(b, 'required');
    if (!usable()) {
      expect(plan.use).toBe('refuse');
      return;
    }
    expect(plan.use).toBe('sandbox');
    const { result } = await describeAndRun(
      runCommandTool,
      { command: `echo x > ${join(b.outside, 'nope')} 2>/dev/null; echo "rc=$?"` },
      await ctxOf(b, sandboxOf(plan, 'required')),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/rc=[1-9]/);
    expect(existsSync(join(b.outside, 'nope'))).toBe(false);
  });

  it('protected paths are read-only through the tool, and one created after start is protected from the next call', async () => {
    const b = mkBox(protectedFiles);
    const plan = planFor(b, 'auto');
    if (!usable()) return;
    const ctx = await ctxOf(b, sandboxOf(plan, 'auto'));
    const { result } = await describeAndRun(
      runCommandTool,
      {
        command:
          'echo x > .envrc; echo "envrc=$?"; echo x > .git/config; echo "gitcfg=$?"; ' +
          'echo x > .git/hooks/pre-commit; echo "hook=$?"; echo y > plain.txt; echo "plain=$?"; echo S=1 > .env.local; echo "envlocal=$?"',
      },
      ctx,
    );
    expect(result.content).toMatch(/envrc=[1-9]/);
    expect(result.content).toMatch(/gitcfg=[1-9]/);
    expect(result.content).toMatch(/hook=[1-9]/);
    expect(result.content).toContain('plain=0');
    expect(readFileSync(join(b.proj, '.envrc'), 'utf8')).toBe('export A=1\n');
    expect(readFileSync(join(b.proj, '.git/config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(b.proj, '.git/hooks/pre-commit'))).toBe(false);
    // .env.local did not exist: the first call could create it (a documented limit); the next call cannot change it
    const second = await describeAndRun(
      runCommandTool,
      { command: 'echo CHANGED > .env.local; echo "again=$?"' },
      ctx,
    );
    expect(second.result.content).toMatch(/again=[1-9]/);
    expect(readFileSync(join(b.proj, '.env.local'), 'utf8')).toBe('S=1\n');
  });

  it('a symlink in the workspace that points outside cannot be written through', async () => {
    const b = mkBox();
    const plan = planFor(b, 'auto');
    if (!usable()) return;
    const ctx = await ctxOf(b, sandboxOf(plan, 'auto'));
    const { result } = await describeAndRun(
      runCommandTool,
      { command: `ln -s ${b.outside} link; echo x > link/f; echo "rc=$?"` },
      ctx,
    );
    expect(result.content).toMatch(/rc=[1-9]/);
    expect(existsSync(join(b.outside, 'f'))).toBe(false);
  });

  it('the credentials of the home directory are not visible through the tool', async () => {
    const b = mkBox();
    mkdirSync(join(b.home, '.ssh'));
    writeFileSync(join(b.home, '.ssh', 'id'), 'PRIVATE\n');
    const plan = planFor(b, 'auto');
    if (!usable()) return;
    const { result } = await describeAndRun(
      runCommandTool,
      { command: `cat ${join(b.home, '.ssh', 'id')} 2>&1; echo end` },
      await ctxOf(b, sandboxOf(plan, 'auto')),
    );
    expect(result.content).not.toContain('PRIVATE');
  });
});

d(
  'run_command: a sandbox that did not start the command is not reported as one that ran it',
  () => {
    const activeStatus: SandboxStatus = {
      state: 'active',
      kind: 'bubblewrap',
      network: true,
      unixSockets: false,
    };
    /** An executable that stands in for bwrap: `body` is its shell script. */
    function fakeBwrap(b: Box, body: string): string {
      const f = join(b.outside, 'fake-bwrap');
      writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return f;
    }

    it('a bwrap that fails at once (exit 1) gives an error that says the command did not run inside it', async () => {
      const b = mkBox();
      const bin = fakeBwrap(b, 'echo "bwrap: Can\'t mkdir x: Not a directory" >&2; exit 1');
      const plan = planFor(b, 'auto', { status: activeStatus, bin });
      expect(plan.use).toBe('sandbox');
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'touch proof' },
        await ctxOf(b, sandboxOf(plan, 'auto')),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/did not confirm that the command ran inside it/);
      expect(result.content).toMatch(/NOT run without the sandbox/);
      expect(result.content).not.toMatch(/ran inside the (bubblewrap|seatbelt) sandbox/);
      expect(result.content).not.toMatch(/WITHOUT/);
      expect(existsSync(join(b.proj, 'proof'))).toBe(false);
    });

    it('a command that was ended by its timeout is not blamed on the sandbox failing to start', async () => {
      const b = mkBox();
      // a wrapper that is still running when the timeout ends it: it never reported an exit code
      const bin = fakeBwrap(b, `echo '{ "child-pid": 7 }' >&3; exec sleep 30`);
      const plan = planFor(b, 'auto', { status: activeStatus, bin });
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'sleep 30', timeout_ms: 1000 },
        await ctxOf(b, sandboxOf(plan, 'auto')),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/timed out/);
      expect(result.content).not.toMatch(/did not confirm/);
      expect(result.content).not.toMatch(/failing to start/);
      expect(result.content).toMatch(/ended by the timeout before the sandbox reported/);
      expect(result.content).toMatch(/NOT run without the sandbox/);
      expect(result.content).not.toMatch(/ran inside the (bubblewrap|seatbelt) sandbox/);
    });

    it('a command that was aborted while it ran is not blamed on the sandbox failing to start', async () => {
      const b = mkBox();
      const bin = fakeBwrap(b, `echo '{ "child-pid": 7 }' >&3; exec sleep 30`);
      const plan = planFor(b, 'auto', { status: activeStatus, bin });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 500);
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'sleep 30' },
        await ctxOf(b, sandboxOf(plan, 'auto'), { signal: ac.signal }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).not.toMatch(/did not confirm/);
      expect(result.content).not.toMatch(/failing to start/);
      expect(result.content).toMatch(/ended by the abort before the sandbox reported/);
      expect(result.content).toMatch(/NOT run without the sandbox/);
    });

    it('a "child-pid" line alone is not proof: bwrap says that before its setup is done', async () => {
      const b = mkBox();
      const bin = fakeBwrap(b, `echo '{ "child-pid": 7 }' >&3; echo failed >&2; exit 1`);
      const plan = planFor(b, 'required', { status: activeStatus, bin });
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'true' },
        await ctxOf(b, sandboxOf(plan, 'required')),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/did not confirm/);
      expect(result.content).not.toMatch(/ran inside the/);
    });

    it('a bwrap that reports the end of the command is believed (exit code of the command kept)', async () => {
      const b = mkBox();
      const bin = fakeBwrap(
        b,
        `echo '{ "child-pid": 7 }' >&3; echo hello; echo '{ "exit-code": 0 }' >&3; exit 0`,
      );
      const plan = planFor(b, 'auto', { status: activeStatus, bin });
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'true' },
        await ctxOf(b, sandboxOf(plan, 'auto')),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain('hello');
      expect(result.content).toMatch(/ran inside the bubblewrap sandbox/);
    });

    it('an abort before the command starts does not claim a sandbox either way', async () => {
      const b = mkBox();
      const plan = planFor(b, 'auto', { status: activeStatus, bin: '/usr/bin/bwrap' });
      const ac = new AbortController();
      ac.abort();
      const { result } = await describeAndRun(
        runCommandTool,
        { command: 'true' },
        await ctxOf(b, sandboxOf(plan, 'auto'), { signal: ac.signal }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toMatch(/^aborted/);
      expect(result.content).not.toMatch(/ran inside the/);
      expect(result.content).not.toMatch(/WITHOUT/);
    });
  },
);

d(
  'run_command: files that hold credentials are hidden, and hiding them does not break every command',
  () => {
    const FILES = ['.netrc', '.git-credentials', '.npmrc', '.pypirc', '.cargo/credentials.toml'];

    it('every default hidden FILE present in the home directory reads empty and the command still runs', async () => {
      const b = mkBox();
      for (const f of FILES) {
        mkdirSync(join(b.home, f, '..'), { recursive: true });
        writeFileSync(join(b.home, f), 'PRIVATE-TOKEN\n');
      }
      mkdirSync(join(b.home, '.ssh'));
      writeFileSync(join(b.home, '.ssh', 'id'), 'PRIVATE-KEY\n');
      // the tool is trusted here even if detection said otherwise: this is the RUN, not the detection
      const bin = findSandboxTool('bwrap');
      if (bin === undefined) {
        expect(detected.status.state).toBe('unavailable');
        return;
      }
      const plan = planFor(b, 'required', {
        status: { state: 'active', kind: 'bubblewrap', network: true, unixSockets: false },
        bin,
      });
      const reads = FILES.map((f) => `cat ${join(b.home, f)}`).join('; ');
      const { result } = await describeAndRun(
        runCommandTool,
        {
          command: `echo started; ${reads}; cat ${join(b.home, '.ssh', 'id')} 2>&1; echo finished`,
        },
        await ctxOf(b, sandboxOf(plan, 'required')),
      );
      expect(result.content).toContain('started');
      expect(result.content).toContain('finished');
      expect(result.content).not.toContain('PRIVATE');
      expect(result.content).not.toMatch(/Not a directory/);
      expect(result.content).toMatch(/ran inside the bubblewrap sandbox/);
      // the host's copies are untouched
      for (const f of FILES) expect(readFileSync(join(b.home, f), 'utf8')).toBe('PRIVATE-TOKEN\n');
    });
  },
);
