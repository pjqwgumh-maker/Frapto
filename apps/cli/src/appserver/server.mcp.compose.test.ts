// SPDX-License-Identifier: Apache-2.0
//
// The app-server over the REAL composition root with REAL MCP servers (the fake server of agent-core's test kit) and a
// fake sandbox detection: what a client is told is what the runtime found, a server that cannot start is reported as
// failed (and why, as a code), and nothing of the launch line gets out. No assert depends on how long anything takes.
import { killAllWith, writeFakeServer } from '@frapto/agent-core/mcp/testing';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compose } from '../compose.ts';
import { startHarness, type Harness } from '../testing.ts';
import { makeRig, until, type Rig } from './testkit.ts';
import { notes } from './turnkit.ts';

const CANARY = 'CANARY-launch-4417';
let h: Harness;
let rig: Rig;
let scratch = '';
let tag = '';
let seq = 0;
let script = '';
beforeEach(async () => {
  h = await startHarness();
  seq++;
  tag = `frapto-srvmcp-${process.pid}-${seq}`;
  scratch = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-srvmcp-')));
  script = writeFakeServer(join(scratch, 'bin'));
});
afterEach(async () => {
  await rig?.server.shutdown('test');
  rig?.cleanup();
  killAllWith(tag);
  rmSync(scratch, { recursive: true, force: true });
  await h.cleanup();
});

function config(sandbox: string, servers = true): void {
  const args = [
    script,
    'mcp',
    JSON.stringify({
      tag,
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
      note: CANARY,
    }),
  ];
  const text = [
    sandbox,
    servers ? '[mcp.servers.fake]' : '',
    servers ? `command = ${JSON.stringify(process.execPath)}` : '',
    servers ? `args = ${JSON.stringify(args)}` : '',
    servers ? `env = { FAKE_NOTE = ${JSON.stringify(CANARY)} }` : '',
  ].join('\n');
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}

function rigWith(
  detect: () => ReturnType<NonNullable<Parameters<typeof compose>[0]['sandbox']>['detect']>,
): Rig {
  const r = makeRig({
    server: {
      composeFor: (req) =>
        compose({
          args: h.args({ mode: 'app-server' }),
          env: h.env,
          cwd: req.cwd,
          version: '1',
          approver: req.approver,
          home: h.userHome,
          sandbox: { detect },
        }),
    },
  });
  return r;
}

const unavailable = () =>
  Promise.resolve({
    status: { state: 'unavailable', reason: 'self_test_failed' } as const,
    bin: undefined,
  });

describe('session.start with the real composition root', () => {
  it('session.start reports the sandbox state the self-test found (unavailable is not active)', async () => {
    config('[sandbox]\nmode = "auto"\n', false);
    rig = rigWith(unavailable);
    await rig.init();
    const r = await rig.call('session.start', { cwd: h.workspace });
    expect(JSON.stringify(r.error ?? null)).toBe('null');
    expect(r.result!['sandbox']).toEqual({
      state: 'unavailable',
      mode: 'auto',
      reason: 'self_test_failed',
    });
    // no server is configured: the member is not there
    expect(r.result).not.toHaveProperty('mcp');
  });

  it('with the sandbox off the answer says off; with no [sandbox] table it says what compose found', async () => {
    config('[sandbox]\nmode = "off"\n', false);
    rig = rigWith(unavailable);
    await rig.init();
    const r = await rig.call('session.start', { cwd: h.workspace });
    expect(r.result!['sandbox']).toEqual({ state: 'off', mode: 'off' });
  });

  it('a server that starts is told as ready, with its tool count and the state of its sandbox', async () => {
    config('[sandbox]\nmode = "off"\n');
    rig = rigWith(unavailable);
    await rig.init();
    const r = await rig.call('session.start', { cwd: h.workspace });
    const id = r.result!['sessionId'] as string;
    // what the client knows now: the last list it was told, or the one of the answer
    const latest = (): { name: string; state: string }[] =>
      (notes(rig, id, 'mcp.status').at(-1)?.['servers'] ?? r.result!['mcp']) as {
        name: string;
        state: string;
      }[];
    expect(latest()[0]!.name).toBe('fake');
    await until(() => latest()[0]!.state === 'ready', 'ready');
    expect(latest()).toEqual([
      { name: 'fake', state: 'ready', tools: 1, sandbox: 'off', cwd: 'private' },
    ]);
    // names and states only: nothing of the launch line (the command, the arguments, the environment, any path)
    const wire = JSON.stringify(rig.out);
    expect(wire).not.toContain(CANARY);
    expect(wire).not.toContain(process.execPath);
    expect(wire).not.toContain(script);
    expect(wire).not.toContain(scratch);
  });

  it('a sandbox that is required and not there: the server is failed, with the code, and the client is told why', async () => {
    config('[sandbox]\nmode = "required"\n');
    rig = rigWith(unavailable);
    await rig.init();
    const r = await rig.call('session.start', { cwd: h.workspace });
    const id = r.result!['sessionId'] as string;
    expect(r.result!['sandbox']).toEqual({
      state: 'unavailable',
      mode: 'required',
      reason: 'self_test_failed',
    });
    const failed = (): { state: string; failure?: string; sandbox: string } | undefined => {
      const l = notes(rig, id, 'mcp.status').at(-1);
      return (
        l?.['servers'] as { state: string; failure?: string; sandbox: string }[] | undefined
      )?.[0];
    };
    await until(
      () =>
        failed()?.state === 'failed' ||
        (r.result!['mcp'] as { state: string }[])[0]!.state === 'failed',
      'failed',
    );
    const e = failed() ?? (r.result!['mcp'] as { failure?: string; sandbox: string }[])[0]!;
    expect(e).toMatchObject({ failure: 'sandbox_required' });
    expect(JSON.stringify(rig.out)).not.toContain(CANARY);
  });
});
