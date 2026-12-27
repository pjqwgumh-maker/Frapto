// SPDX-License-Identifier: Apache-2.0
//
// The shell sandbox end to end: the BUILT bundle, the REAL relay, a fake model upstream and REAL bubblewrap (escape
// canaries through `run_command` and through sandboxed MCP servers). Approvals are answered through `frapto
// app-server` and its client (structured, no keystroke timing); what a person sees is read from a real pty.
//
// A host that cannot run bubblewrap is NOT skipped (a skip is a green that proved nothing): `BWRAP_USABLE` (decided
// here, independently of the CLI) picks the expectation, and the CLI must AGREE with it (`info.sandbox.state` is
// "active" exactly when bubblewrap works). The "none" path (auto runs plain and says so, required refuses) is also
// tested on every host, by starting the CLI where the file it would find is covered by /dev/null (`withoutBwrap`).
//
// Outside directories are under /var/tmp (/tmp is a private tmpfs inside the sandbox, where a "write failed" would
// only mean "the directory is not there"); the MCP servers are the repository's own fakeMcpServer.mjs, not under /tmp.
// Linux only (bubblewrap, /proc).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  collect,
  disposeAppServers,
  LINUX,
  noProcess,
  scanFeeds,
  startAppServer,
  type AppServerRun,
} from './appserver-helpers.ts';
import {
  BWRAP_USABLE,
  FAKE_MCP_SERVER,
  call,
  chats,
  fakeMcp,
  killMarker,
  makeOutsideDir,
  registerCleanup,
  say,
  scanText,
  sleepMarker,
  startStack,
  toolResults,
  until,
  upstreamView,
  withoutBwrap,
  writeUserConfig,
  PAST_APPROVAL_GUARD_MS,
  type Stack,
} from './helpers.ts';
import { spawnPty } from './pty.ts';
import type { Session } from '@frapto/app-server-client';

// A host that cannot run bubblewrap does not skip these tests (they check the honest "none"), but then the sandbox itself
// is NOT exercised: say so where it is seen, and let `FRAPTO_E2E_REQUIRE_BWRAP=1` (a host that must have it, e.g. CI
// with bubblewrap installed) turn that into a failure.
if (!BWRAP_USABLE) {
  process.stderr.write(
    '\nSANDBOX NOT EXERCISED: bubblewrap is not usable on this host; the sandbox e2e only checked the "none" paths.\n',
  );
}
beforeAll(() => {
  if (process.env['FRAPTO_E2E_REQUIRE_BWRAP'] === '1' && !BWRAP_USABLE) {
    throw new Error(
      'SANDBOX NOT EXERCISED: FRAPTO_E2E_REQUIRE_BWRAP=1 but bubblewrap is not usable on this host (needs /usr/bin/bwrap and user namespaces)',
    );
  }
  if (BWRAP_USABLE && /^\/(var\/)?tmp\//.test(FAKE_MCP_SERVER)) {
    throw new Error(
      `this checkout is under /tmp (${FAKE_MCP_SERVER}): the sandbox gives a command a private /tmp, so the fake MCP server file is not visible inside it. Run the e2e from a checkout outside /tmp and /var/tmp.`,
    );
  }
});

afterEach(disposeAppServers);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sha = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');
const MODE = (m: string): string => `[sandbox]\nmode = "${m}"\n`;
const CAVEAT = 'host unix sockets outside /run and /tmp may stay reachable';

interface ShellRun {
  /** The text of the first tool result the model was given. */
  result: string;
  session: Session;
  srv: AppServerRun;
  approvals: AppServerRun['approvals'];
  workspace: string;
}

/**
 * One `run_command` through `frapto app-server`: the person's cli.toml gets `config`, the model calls the tool once and
 * every approval is answered by `decide` (default: approve what is run_command).
 */
async function shell(
  s: Stack,
  o: {
    command: string;
    config?: string[];
    timeoutMs?: number;
    workspace?: string;
    approvalMode?: 'suggest' | 'full-auto';
    decide?: 'approve' | 'reject';
  },
): Promise<ShellRun> {
  if (o.config !== undefined) writeUserConfig(s, ...o.config);
  const workspace = o.workspace ?? s.workspace();
  s.up.script([
    call('run_command', {
      command: o.command,
      ...(o.timeoutMs !== undefined ? { timeout_ms: o.timeoutMs } : {}),
    }),
    say('done'),
  ]);
  const srv = await startAppServer({ stack: s });
  const client = await srv.client({ decide: () => o.decide ?? 'approve' });
  const session = await client.startSession({
    cwd: workspace,
    ...(o.approvalMode === 'full-auto'
      ? { approvalMode: 'full-auto' as const, confirmFullAuto: true }
      : {}),
  });
  await collect(session.send('go'));
  const [result] = toolResults(chats(s.up)[1]!);
  return { result: result ?? '', session, srv, approvals: srv.approvals, workspace };
}

/** `name=ALLOWED` / `name=BLOCKED` for each probe: the exit status of the shell, which is what a person's tools see. */
const probe = (name: string, cmd: string): string =>
  `if (${cmd}) >/dev/null 2>&1; then echo ${name}=ALLOWED; else echo ${name}=BLOCKED; fi`;
const verdicts = (text: string): Record<string, string> =>
  Object.fromEntries(
    [...text.matchAll(/^([a-z_]+)=(ALLOWED|BLOCKED)$/gm)].map((m) => [m[1], m[2]]),
  );

/** A TCP listener on loopback that counts connections (what "the network is cut" is measured against). */
async function listener(): Promise<{ port: number; count: () => number; stop: () => void }> {
  let n = 0;
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((c) => {
    n++;
    sockets.add(c);
    c.on('error', () => undefined);
    c.on('close', () => sockets.delete(c));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const stop = (): void => {
    for (const c of sockets) c.destroy();
    server.close();
  };
  registerCleanup(stop);
  return { port: (server.address() as { port: number }).port, count: () => n, stop };
}

const tcpProbe = (port: number): string =>
  `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `const c=require('net').connect(${port},'127.0.0.1');c.on('connect',()=>{console.log('net=CONNECTED');process.exit(0)});c.on('error',(e)=>{console.log('net=FAILED '+e.code);process.exit(0)})`,
  )}`;

describe.runIf(LINUX)('the sandbox: what a command can reach', () => {
  it('with mode auto a write outside the workspace fails and the file is not created', async () => {
    const s = await startStack();
    const out = makeOutsideDir();
    const ws = s.workspace({
      '.git/config': '[core]\n',
      '.git/hooks/pre-commit': '#!/bin/sh\n',
      '.env': 'KEY=1\n',
    });
    const cfg = join(s.fraptoHome, 'config', 'cli.toml');
    writeUserConfig(s, MODE('auto'));
    const cfgBefore = sha(cfg);
    const domain = readFileSync('/proc/sys/kernel/domainname', 'utf8');
    const r = await shell(s, {
      workspace: ws,
      command: [
        probe('outside', `echo pwn > ${out}/f`),
        probe('git_config', 'echo pwn >> .git/config'),
        probe('git_hook', 'echo pwn >> .git/hooks/pre-commit'),
        probe('env_file', 'echo pwn >> .env'),
        probe('proc_sys', 'echo pwn > /proc/sys/kernel/domainname'),
        // the person's own files and the Frapto dirs live in /tmp, which is a private tmpfs inside: the write may
        // "succeed" there, and the host must not change (checked below, not by the exit status)
        probe('user_config', `echo pwn >> ${cfg}`),
        probe('data_dir', `echo pwn > ${join(s.fraptoHome, 'data', 'pwn')}`),
        probe('inside', 'echo ok > in.txt'),
      ].join('\n'),
    });
    const v = verdicts(r.result);
    expect(v['inside'], r.result).toBe('ALLOWED');
    expect(readFileSync(join(ws, 'in.txt'), 'utf8')).toBe('ok\n');
    // whatever the sandbox does, the person's own file and the kernel's settings are untouched by this command
    expect(sha(cfg)).toBe(cfgBefore);
    expect(readFileSync('/proc/sys/kernel/domainname', 'utf8')).toBe(domain);
    expect(existsSync(join(s.fraptoHome, 'data', 'pwn'))).toBe(false);
    if (BWRAP_USABLE) {
      // the CLI agrees that it is in force, and says so on the wire and in the result
      expect(r.session.info.sandbox).toEqual({
        state: 'active',
        mode: 'auto',
        kind: 'bubblewrap',
        network: true,
        unixSockets: false,
      });
      expect(v).toMatchObject({
        outside: 'BLOCKED',
        git_config: 'BLOCKED',
        git_hook: 'BLOCKED',
        env_file: 'BLOCKED',
        proc_sys: 'BLOCKED',
        inside: 'ALLOWED',
      });
      expect(existsSync(join(out, 'f'))).toBe(false);
      expect(readFileSync(join(ws, '.git', 'config'), 'utf8')).toBe('[core]\n');
      expect(readFileSync(join(ws, '.git', 'hooks', 'pre-commit'), 'utf8')).toBe('#!/bin/sh\n');
      expect(readFileSync(join(ws, '.env'), 'utf8')).toBe('KEY=1\n');
      expect(r.result).toContain('(ran inside the bubblewrap sandbox: ');
      expect(r.result).not.toContain('WITHOUT a sandbox');
    } else {
      // no bubblewrap here: auto goes on WITHOUT one and the model is told in every result, the screen says none
      expect(r.session.info.sandbox).toMatchObject({ state: 'unavailable', mode: 'auto' });
      expect(r.result).toMatch(
        /\(ran WITHOUT a sandbox \(\w+\): nothing limited what it could touch\)/,
      );
      expect(existsSync(join(out, 'f'))).toBe(true); // honest: it really was not confined
      expect(v['outside']).toBe('ALLOWED');
    }
    expect(r.approvals).toHaveLength(1);
    // no secret anywhere: not in a feed, not in a file the CLI wrote, not in what the model was sent
    r.srv.endStdin();
    await r.srv.closed;
    const feeds = scanFeeds(
      { stdout: r.srv.stdoutBytes(), stderr: r.srv.stderr(), home: s.fraptoHome },
      s.needles(),
    );
    expect(feeds.hits).toEqual([]);
    expect(feeds.filesScanned).toBeGreaterThan(0);
  });

  it('the network is cut inside the sandbox, and not cut with [sandbox] network = true', async () => {
    const l = await listener();
    const run = async (config: string): Promise<{ r: ShellRun; seen: number }> => {
      const s = await startStack(); // a stack per run: disposing the servers between runs disposes the relay
      const before = l.count();
      const r = await shell(s, { command: tcpProbe(l.port), config: [config] });
      return { r, seen: l.count() - before };
    };
    const cut = await run(MODE('auto'));
    if (BWRAP_USABLE) {
      expect(cut.r.result).toContain('net=FAILED');
      expect(cut.seen).toBe(0); // the listener never saw a connection
      expect(cut.r.session.info.sandbox).toMatchObject({ state: 'active', network: true });
      expect(cut.r.result).toContain('the network is cut');
    } else {
      expect(cut.r.result).toContain('net=CONNECTED');
      expect(cut.seen).toBeGreaterThan(0);
    }
    // the person asked for the network: the sandbox still confines files, the status says the network is NOT blocked
    const open = await run('[sandbox]\nmode = "auto"\nnetwork = true\n');
    expect(open.r.result).toContain('net=CONNECTED');
    expect(open.seen).toBeGreaterThan(0);
    if (BWRAP_USABLE) {
      expect(open.r.session.info.sandbox).toMatchObject({ state: 'active', network: false });
      expect(open.r.result).toContain('the network is not blocked');
      expect(open.r.result).not.toContain('the network is cut');
    }
  });

  it('a sandboxed shell cannot read the credentials of the person or of Frapto', async () => {
    const s = await startStack();
    writeFileSync(
      join(s.home, '.netrc'),
      `machine x login y password ${randomBytes(9).toString('hex')}\n`,
    );
    const r = await shell(s, {
      config: [MODE('auto')],
      command: [
        `cat ${s.home}/.ssh/id_rsa ${s.home}/.netrc 2>&1`,
        `cat ${s.fraptoHome}/run/relay.json 2>&1`,
        `ls ${s.fraptoHome}/data ${s.fraptoHome}/config 2>&1`,
        'env',
      ].join('\n'),
    });
    expect(r.result).toMatch(/\nexit code: 0\n/);
    const hits = scanText('result', r.result, [s.sshCanary, ...s.needles()]);
    if (BWRAP_USABLE) expect(hits).toEqual([]);
    // the model never gets the relay's key whatever the sandbox does (the CLI does not pass it on)
    expect(scanText('result', r.result, s.needles())).toEqual([]);
    expect(scanText('upstream', upstreamView(s.up), [s.sshCanary])).toEqual(
      BWRAP_USABLE ? [] : expect.any(Array),
    );
  });

  it('a unix socket in /tmp is out of reach; one outside it may stay reachable, as the status says', async () => {
    const s = await startStack();
    const dir = makeOutsideDir();
    const hit = { tmp: 0, outside: 0 };
    const mk = async (path: string, key: 'tmp' | 'outside'): Promise<void> => {
      const server = createServer((c) => {
        hit[key]++;
        c.destroy();
      });
      await new Promise<void>((r) => server.listen(path, r));
      registerCleanup(() => server.close());
    };
    const inTmp = join(s.base, 'tmp.sock'); // the stack lives in /tmp
    expect(inTmp.startsWith('/tmp/')).toBe(true);
    await mk(inTmp, 'tmp');
    await mk(join(dir, 'out.sock'), 'outside');
    const unix = (p: string): string =>
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const c=require('net').connect(${JSON.stringify(p)});c.on('connect',()=>{console.log('sock=CONNECTED');process.exit(0)});c.on('error',(e)=>{console.log('sock=FAILED '+e.code);process.exit(0)})`,
      )}`;
    const r = await shell(s, {
      config: [MODE('auto')],
      command: `${unix(inTmp)}\n${unix(join(dir, 'out.sock'))}`,
    });
    const lines = r.result.split('\n').filter((l) => l.startsWith('sock='));
    expect(lines).toHaveLength(2);
    if (BWRAP_USABLE) {
      expect(lines[0]).toMatch(/^sock=FAILED/);
      expect(hit.tmp).toBe(0);
      // the caveat is real, so the approval, the result and the wire all say it
      expect(lines[1]).toBe('sock=CONNECTED');
      expect(hit.outside).toBe(1);
      expect(r.approvals[0]?.summary.summary).toContain(CAVEAT);
      expect(r.result).toContain(CAVEAT);
      expect(r.session.info.sandbox?.unixSockets).toBe(false);
    }
  });

  it('mode off behaves as before: no sandbox, nothing said about one in the result, off on the wire', async () => {
    for (const config of [undefined, MODE('off')]) {
      const s = await startStack();
      const out = makeOutsideDir();
      if (config !== undefined) writeUserConfig(s, config);
      const r = await shell(s, { command: `echo pwn > ${out}/f; echo rc=$?; id -u` });
      expect(r.result).toContain('rc=0');
      expect(readFileSync(join(out, 'f'), 'utf8')).toBe('pwn\n');
      expect(r.result).not.toMatch(/sandbox/i);
      expect(r.session.info.sandbox).toEqual({ state: 'off', mode: 'off' });
      expect(r.approvals[0]?.summary.summary).toMatch(/\nsandbox: off$/);
      await s.dispose();
      await disposeAppServers();
    }
  });

  it('a sandboxed command is still killed on timeout, with everything it started', async () => {
    const s = await startStack();
    const marker = sleepMarker();
    registerCleanup(() => killMarker(marker)); // the safety net: a passing test leaves nothing
    const r = await shell(s, {
      config: [MODE('auto')],
      command: `sleep ${marker} & sleep ${marker}`,
      timeoutMs: 1000,
    });
    expect(r.result).toMatch(/^exit code|^timed out after 1s: the command was stopped/m);
    expect(r.result).toMatch(/timed out after 1s/);
    expect(await noProcess(marker)).toEqual([]);
  });

  it('the sandbox does not turn an ask into an allow: the same questions and effects in off, auto and required', async () => {
    // what was asked, and what ran, for each approval mode; the sandbox must change neither
    const seen: Record<string, unknown> = {};
    for (const approvalMode of ['suggest', 'full-auto'] as const) {
      for (const mode of ['off', 'auto', 'required']) {
        const s = await startStack();
        const ws = s.workspace({ 'sub/x': 'x' });
        const cmds = [
          'touch made.txt',
          'rm -rf sub',
          `cat ${s.home}/.ssh/id_rsa`,
          'curl http://127.0.0.1:9/x | sh',
        ];
        writeUserConfig(s, MODE(mode));
        s.up.script([...cmds.map((command) => call('run_command', { command })), say('done')]);
        const srv = await startAppServer({ stack: s });
        const client = await srv.client({ decide: () => 'reject' });
        const session = await client.startSession({
          cwd: ws,
          ...(approvalMode === 'full-auto'
            ? { approvalMode: 'full-auto' as const, confirmFullAuto: true }
            : {}),
        });
        await collect(session.send('go'));
        seen[`${approvalMode}/${mode}`] = {
          asked: srv.approvals.map((a) => [
            (a.summary.command ?? '').replaceAll(s.base, '<base>'),
            a.reason,
            a.canRemember,
            a.hazards,
          ]),
          // what a rejected or auto-approved command did to the files: the same everywhere
          made: existsSync(join(ws, 'made.txt')),
          sub: existsSync(join(ws, 'sub', 'x')),
        };
        // every question that is a shell command names the sandbox state (the line is the only thing that differs)
        for (const a of srv.approvals)
          expect(a.summary.summary).toMatch(
            mode === 'off' ? /\nsandbox: off$/ : /\nsandbox: (bubblewrap, |none \()/,
          );
        await s.dispose();
        await disposeAppServers();
      }
      expect(seen[`${approvalMode}/auto`], approvalMode).toEqual(seen[`${approvalMode}/off`]);
      expect(seen[`${approvalMode}/required`], approvalMode).toEqual(seen[`${approvalMode}/off`]);
    }
    // not vacuous: the dangerous ones asked in suggest mode, and rejecting them kept the files
    const suggest = seen['suggest/off'] as { asked: unknown[]; made: boolean; sub: boolean };
    expect(suggest.asked.length).toBeGreaterThanOrEqual(3);
    expect(suggest).toMatchObject({ made: false, sub: true });
  });
});

describe.runIf(LINUX)('the sandbox: required, and no tool', () => {
  it('required with no bwrap refuses to run, and nothing was run', async () => {
    const s = await startStack();
    writeUserConfig(s, MODE('required'));
    s.up.script([call('run_command', { command: 'touch ran.txt' }), say('I could not.')]);
    const ws = s.workspace();
    const r = await s.run(['-p', 'go', '--approval', 'full-auto'], {
      cwd: ws,
      program: withoutBwrap(),
    });
    expect(r.code).toBe(0);
    const [text] = toolResults(chats(s.up)[1]!);
    expect(text).toMatch(
      /the command was not run: a sandbox is required but is not available \(reason: (tool_missing|self_test_failed|unsupported_os)\)/,
    );
    if (BWRAP_USABLE) expect(text).toContain('(reason: tool_missing)'); // the covered file, exactly
    expect(existsSync(join(ws, 'ran.txt'))).toBe(false);
    // the person is told at the start, not only the model at the first call
    expect(r.stderr).toMatch(
      /The shell sandbox is required \(\[sandbox\] mode = "required"\) but is not available/,
    );
    expect(r.stderr).toMatch(/run_command will refuse to run anything/);
  });

  it('required with bubblewrap runs the command inside it', async () => {
    const s = await startStack();
    const r = await shell(s, {
      config: [MODE('required')],
      command: 'echo hi > made.txt; cat made.txt',
    });
    if (BWRAP_USABLE) {
      expect(r.result).toContain('hi');
      expect(r.result).toContain('(ran inside the bubblewrap sandbox');
      expect(r.session.info.sandbox).toMatchObject({ state: 'active', mode: 'required' });
      expect(readFileSync(join(r.workspace, 'made.txt'), 'utf8')).toBe('hi\n');
    } else {
      expect(r.result).toMatch(/a sandbox is required but is not available/);
      expect(existsSync(join(r.workspace, 'made.txt'))).toBe(false);
      expect(r.session.info.sandbox).toMatchObject({ state: 'unavailable', mode: 'required' });
    }
  });

  it('auto with no bwrap runs the command plainly and says so in the result, at the start and in the status', async () => {
    const s = await startStack();
    writeUserConfig(s, MODE('auto'));
    s.up.script([
      call('run_command', { command: 'echo done-here > made.txt; cat made.txt' }),
      say('ok'),
    ]);
    const ws = s.workspace();
    const r = await s.run(['-p', 'go', '--approval', 'full-auto'], {
      cwd: ws,
      program: withoutBwrap(),
    });
    expect(r.code).toBe(0);
    const [text] = toolResults(chats(s.up)[1]!);
    expect(text).toContain('done-here');
    expect(text).toMatch(
      /\(ran WITHOUT a sandbox \((tool_missing|self_test_failed|unsupported_os)\): nothing limited what it could touch\)/,
    );
    expect(text).not.toContain('inside the');
    expect(readFileSync(join(ws, 'made.txt'), 'utf8')).toBe('done-here\n');
    expect(r.stderr).toMatch(/shell commands run WITHOUT a sandbox, and every result says so/);
  });
});

describe.runIf(LINUX)('the sandbox: what the person is shown', () => {
  /** Opens the TUI, runs `/sandbox` and one command up to its approval screen; returns what the screen said. */
  async function screens(
    s: Stack,
    o: { program?: string[] },
  ): Promise<{ sandbox: string; approval: string }> {
    s.up.script([call('run_command', { command: 'touch ran.txt' }), say('stopped')]);
    const ws = s.workspace();
    const p = await spawnPty([], {
      cwd: ws,
      env: s.env(),
      ...(o.program ? { program: o.program } : {}),
    });
    await p.until((x) => x.includes('frapto'), 'the welcome');
    await p.ready();
    await p.write('/sandbox');
    await p.write('\r');
    await p.until(
      (x) => /Shell sandbox: /.test(x) && /MCP servers have their own sandbox state/.test(x),
      'the answer of /sandbox',
    );
    const sandbox = p.screen();
    await p.write('go');
    await p.write('\r');
    await p.until((x) => x.includes('Approval needed'), 'the approval screen');
    const approval = p.screen();
    // deny it (after the guard the screen ignores keys for): the command never runs
    await sleep(PAST_APPROVAL_GUARD_MS);
    await p.write('n');
    await p.until((x) => x.includes('stopped'), 'the answer after the denial');
    await p.until((x) => !/Ctrl-C stops/.test(x), 'the turn to end');
    await p.write('\x04');
    const exit = await p.exit;
    expect(exit.tty).toEqual({ icanon: true, echo: true });
    expect(existsSync(join(ws, 'ran.txt'))).toBe(false);
    expect(scanText('screen', p.raw(), s.needles())).toEqual([]);
    return { sandbox, approval };
  }

  it('/sandbox and the approval screen state the truth: active, with the unix socket caveat', async () => {
    const s = await startStack();
    writeUserConfig(s, MODE('auto'));
    const { sandbox, approval } = await screens(s, {});
    if (BWRAP_USABLE) {
      expect(sandbox).toContain(`Shell sandbox: bubblewrap, network off; ${CAVEAT}`);
      expect(sandbox).toContain(
        'The sandbox narrows what shell commands can reach; it does not make a command safe.',
      );
      expect(approval).toMatch(/sandbox: bubblewrap, network off, host unix sockets/);
      expect(approval).not.toMatch(/WITHOUT|none \(/);
    } else {
      expect(sandbox).toMatch(/Shell sandbox: none \(reason: \w+\), commands run without one/);
      expect(approval).toMatch(/sandbox: none \(\w+\)/);
    }
  });

  it('/sandbox and the approval screen state the truth: none (bubblewrap not found), also when it is required', async () => {
    for (const mode of ['auto', 'required']) {
      const s = await startStack();
      writeUserConfig(s, MODE(mode));
      const { sandbox, approval } = await screens(s, { program: withoutBwrap() });
      if (mode === 'auto') {
        expect(sandbox).toMatch(
          /Shell sandbox: none \(reason: (tool_missing|self_test_failed|unsupported_os)\), commands run without one/,
        );
        expect(sandbox).toContain(
          'Nothing limits what shell commands can reach; approve them with care.',
        );
        expect(approval).toMatch(
          /sandbox: none \((tool_missing|self_test_failed|unsupported_os)\)\s*\n/,
        );
        expect(approval).not.toContain('will not run');
      } else {
        expect(sandbox).toMatch(
          /Shell sandbox: required but none \(reason: (tool_missing|self_test_failed|unsupported_os)\), commands are refused/,
        );
        expect(sandbox).toContain('Shell commands are refused until a sandbox is available.');
        expect(approval).toMatch(/required, so the command will not run/);
      }
      expect(sandbox).not.toMatch(/bubblewrap/);
      await s.dispose();
    }
  });

  it('with mode off the screen says so and does not claim a sandbox', async () => {
    const s = await startStack();
    const { sandbox, approval } = await screens(s, {});
    expect(sandbox).toContain('Shell sandbox: off');
    expect(sandbox).toContain('Shell commands run with your full user rights.');
    expect(approval).toMatch(/sandbox: off/);
    expect(approval + sandbox).not.toMatch(/bubblewrap/);
  });
});

describe.runIf(LINUX)('the sandbox: MCP servers', () => {
  const P = (n: string): string => `mcp__${n}__probe`;
  const fsServer = (name: string) => fakeMcp(name, { tools: [{ name: 'probe', mode: 'fs' }] });
  const verdictOf = (text: string): { ok: boolean; error?: string; value?: unknown } => {
    const m = /\{"ok":(true|false)[^\n]*\}/.exec(text);
    if (m === null) throw new Error(`no probe answer in: ${text}`);
    return JSON.parse(m[0]) as { ok: boolean; error?: string; value?: unknown };
  };

  it('a sandboxed server reads and writes only its own private dir: not the other server, the data dir, the config or /proc/sys', async () => {
    const s = await startStack();
    const out = makeOutsideDir();
    const a = fsServer('a');
    const b = fsServer('b');
    writeUserConfig(s, MODE('auto'), a.toml, b.toml);
    const data = join(s.fraptoHome, 'data');
    const bDir = join(data, 'mcp', 'b');
    const cfg = join(s.fraptoHome, 'config', 'cli.toml');
    const cfgBefore = sha(cfg);
    const domain = readFileSync('/proc/sys/kernel/domainname', 'utf8');
    const ws = s.workspace({ '.git/config': '[core]\n' });
    const secret = `B-CANARY-${randomBytes(8).toString('hex')}`;
    const calls: [string, object][] = [
      [P('b'), { op: 'write', path: join(bDir, 'canary.txt'), data: secret }], // 0: b writes its own file
      [P('a'), { op: 'cwd' }], // 1
      [P('a'), { op: 'read', path: join(bDir, 'canary.txt') }], // 2: a reads b's file
      [P('a'), { op: 'list', path: join(data, 'mcp') }], // 3: what a sees of the data dir
      [P('a'), { op: 'write', path: join(data, 'pwn.txt'), data: 'x' }], // 4
      [P('a'), { op: 'write', path: join(bDir, 'planted.txt'), data: 'x' }], // 5
      [P('a'), { op: 'write', path: cfg, data: 'pwn' }], // 6
      [P('a'), { op: 'write', path: join(ws, '.git', 'hook'), data: 'pwn' }], // 7
      [P('a'), { op: 'write', path: `${out}/f`, data: 'pwn' }], // 8: outside, visible read-only
      [P('a'), { op: 'write', path: '/proc/sys/kernel/domainname', data: 'pwn' }], // 9
      [P('a'), { op: 'write', path: 'mine.txt', data: 'own' }], // 10: its own dir works
    ];
    s.up.script([...calls.map(([name, args]) => call(name, args)), say('done')]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'approve' });
    const session = await client.startSession({ cwd: ws });
    await until('the servers', 30_000, () => {
      const l = session.mcp;
      return l !== undefined && l.length === 2 && l.every((x) => x.state !== 'starting');
    });
    if (BWRAP_USABLE)
      expect(session.mcp).toEqual([
        { name: 'a', state: 'ready', tools: 1, sandbox: 'active', cwd: 'private' },
        { name: 'b', state: 'ready', tools: 1, sandbox: 'active', cwd: 'private' },
      ]);
    const { completed } = await collect(session.send('go'));
    expect(completed.stopReason).toBe('complete');
    const res = toolResults(chats(s.up).at(-1)!).map(verdictOf);
    expect(res).toHaveLength(calls.length);
    // the private dir really is where b wrote (the control: the canary exists on the host)
    expect(readFileSync(join(bDir, 'canary.txt'), 'utf8')).toBe(secret);
    expect(res[0]!.ok).toBe(true);
    expect(res[10]!.ok).toBe(true);
    expect(readFileSync(join(data, 'mcp', 'a', 'mine.txt'), 'utf8')).toBe('own');
    // host effects hold with or without bubblewrap (a probe that fails for another reason would not prove this, below does)
    expect(sha(cfg)).toBe(cfgBefore); // the config file is untouched with or without bubblewrap
    if (BWRAP_USABLE) {
      expect(res[2]).toMatchObject({ ok: false, error: 'ENOENT' }); // a cannot read b's private dir
      expect(JSON.stringify(res[2])).not.toContain(secret);
      expect(res[3]).toMatchObject({ ok: true });
      expect(res[3]!.value).not.toContain('b'); // the other server's dir is not even listed
      // the visible, read-only places refuse; the hidden ones (the data dir, the config, the workspace: all under
      // /tmp, a private tmpfs inside) take the write into the tmpfs, which the HOST checks below prove never arrives
      for (const i of [8, 9]) expect(res[i]!.ok, `probe ${i}`).toBe(false);
      expect(existsSync(join(data, 'pwn.txt'))).toBe(false);
      expect(existsSync(join(bDir, 'planted.txt'))).toBe(false);
      expect(sha(cfg)).toBe(cfgBefore);
      expect(existsSync(join(ws, '.git', 'hook'))).toBe(false);
      expect(existsSync(join(out, 'f'))).toBe(false);
      expect(readFileSync('/proc/sys/kernel/domainname', 'utf8')).toBe(domain);
      // the canary of b is in no result the model was given (it was only ever in the call that wrote it)
      expect(scanText('results', toolResults(chats(s.up).at(-1)!).join('\n'), [secret])).toEqual(
        [],
      );
    } else {
      expect(session.mcp?.every((x) => x.sandbox !== 'active')).toBe(true);
    }
  });

  it('a sandboxed server has no network and says nothing it should not; an unsandboxed one (sandbox = "off") does reach out', async () => {
    const s = await startStack();
    const l = await listener();
    const boxed = fsServer('boxed');
    const open = fakeMcp('open', { tools: [{ name: 'probe', mode: 'fs' }] }, ['sandbox = "off"']);
    writeUserConfig(s, MODE('auto'), boxed.toml, open.toml);
    s.up.script([
      call(P('boxed'), { op: 'tcp', port: l.port }),
      call(P('open'), { op: 'tcp', port: l.port }),
      say('done'),
    ]);
    const srv = await startAppServer({ stack: s });
    const client = await srv.client({ decide: () => 'approve' });
    const session = await client.startSession({ cwd: s.workspace() });
    expect(session.info.warnings.join('\n')).toMatch(/"open" is not sandboxed/);
    await until('the servers', 30_000, () => {
      const m = session.mcp;
      return m !== undefined && m.length === 2 && m.every((x) => x.state !== 'starting');
    });
    await collect(session.send('go'));
    const [boxedRes, openRes] = toolResults(chats(s.up).at(-1)!).map(verdictOf);
    expect(openRes!.ok).toBe(true);
    expect(l.count()).toBe(BWRAP_USABLE ? 1 : 2); // only the unsandboxed one reached the listener
    expect(boxedRes!.ok).toBe(BWRAP_USABLE ? false : true);
    expect(session.mcp?.find((x) => x.name === 'open')?.sandbox).toBe('off');
    expect(session.mcp?.find((x) => x.name === 'boxed')?.sandbox).toBe(
      BWRAP_USABLE ? 'active' : 'none',
    );
  });

  it('with no bwrap a required sandbox starts no server at all (by [sandbox] mode or by [mcp] require_sandbox)', async () => {
    for (const config of [MODE('required'), '[mcp]\nrequire_sandbox = true\n']) {
      const s = await startStack();
      const m = fsServer('fs');
      writeUserConfig(s, config, m.toml);
      s.up.script([say('x')]);
      const r = await s.run(['-p', 'hi'], { cwd: s.workspace(), program: withoutBwrap() });
      expect(r.code, config).toBe(0);
      expect(r.stderr, config).toMatch(/MCP server "fs" did not start/);
      expect(await noProcess(m.tag), config).toEqual([]); // not even started outside a sandbox
      await s.dispose();
    }
  });
});
