// SPDX-License-Identifier: Apache-2.0
//
// spawnServer with a sandbox, against the REAL bubblewrap (Linux; run as root with bwrap 0.9.0 is all that was ever
// checked). Where bubblewrap cannot work here each test checks the honest alternative instead (detection says
// `unavailable`). The directories live under /var/tmp because the sandbox puts a tmpfs on /tmp.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { writeFakeServer } from '../mcp/fakeServer.js';
import { newChildMark } from './marker.js';
import {
  detectSandboxPinned,
  findSandboxTool,
  resolveSandbox,
  selfTest,
  type ResolvedSandbox,
} from './sandbox.js';
import {
  activeServerCount,
  killActiveServerGroups,
  spawnServer,
  type ServerProcess,
} from './serverProcess.js';
import { killAllWith, processesWith, uniqueSleep, waitFor } from './testsupport.js';

// The tests below count the `frapto-srv-*` directories of THIS file's servers in the temporary directory; other test
// files start servers at the same time. Each file therefore gets a temporary directory of its own (not /tmp: a
// sandbox puts a tmpfs there).
const ownTmp = process.platform === 'linux' ? '/var/tmp' : tmpdir();
let tmpRoot: string | undefined;
let savedTmp: string | undefined;
beforeAll(() => {
  tmpRoot = realpathSync(mkdtempSync(join(ownTmp, 'frapto-srvtmp-')));
  savedTmp = process.env['TMPDIR'];
  process.env['TMPDIR'] = tmpRoot;
});
afterAll(() => {
  if (savedTmp === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = savedTmp;
  if (tmpRoot !== undefined) rmSync(tmpRoot, { recursive: true, force: true });
});

const d = describe.skipIf(process.platform !== 'linux');

let base: string;
let bin: string | undefined;
let script: string;
const live: ServerProcess[] = [];
const markers: string[] = [];

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join('/var/tmp', 'frapto-srvsbx-')));
  script = writeFakeServer(join(base, 'bin'));
  const det = await detectSandboxPinned({
    platform: 'linux',
    which: (n) => findSandboxTool(n),
    selfTest: (k, b) => selfTest(k, { bin: b }),
  });
  if (det.status.state === 'active') bin = det.bin;
});
afterEach(async () => {
  for (const s of live.splice(0)) await s.stop({ graceMs: 20, termMs: 20 });
  killActiveServerGroups();
  for (const m of markers.splice(0)) killAllWith(m);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function privateDir(): string {
  const p = join(realpathSync(mkdtempSync(join(base, 'case-'))), 'private');
  mkdirSync(p, { mode: 0o700 });
  return p;
}

function sandboxFor(root: string): ResolvedSandbox {
  const r = resolveSandbox({
    kind: 'bubblewrap',
    mode: 'required',
    config: { network: false, hide: [], writable: [] },
    root,
    home: join(base, 'home'),
    protectedRoots: [join(base, 'home', '.frapto')],
    bin: bin as string,
    exists: existsSync,
    list: (dir) => readdirSync(dir),
  });
  if (!r.ok) throw new Error(`resolve refused: ${r.reason}`);
  return r.resolved;
}

function start(cwd: string, mode: string, arg?: string): ServerProcess {
  const s = spawnServer({
    name: 'boxed',
    command: process.execPath,
    args: arg === undefined ? [script, mode] : [script, mode, arg],
    cwd,
    env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
    mark: newChildMark(),
    sandbox: sandboxFor(cwd),
  });
  live.push(s);
  return s;
}

async function firstLine(s: ServerProcess): Promise<string> {
  let text = '';
  for await (const c of s.stdout) {
    text += Buffer.from(c).toString('utf8');
    if (text.includes('\n')) break;
  }
  return text.split('\n')[0] ?? '';
}

d('a server in a sandbox', () => {
  it('cannot write outside its private directory, and can write inside it', async () => {
    if (bin === undefined) return; // honest alternative: detection said unavailable (checked by the sandbox tests)
    const cwd = privateDir();
    const outside = join(cwd, '..', 'outside.txt');
    const denied = start(cwd, 'write', outside);
    expect(await firstLine(denied)).toMatch(/^failed:(EROFS|EACCES|EPERM)$/);
    expect(denied.sandboxed).toBe(true);
    expect(existsSync(outside)).toBe(false);
    const allowed = start(cwd, 'write', join(cwd, 'inside.txt'));
    expect(await firstLine(allowed)).toBe('wrote');
    expect(existsSync(join(cwd, 'inside.txt'))).toBe(true);
  });

  it('its temporary directory is made for the start and gone after the stop', async () => {
    if (bin === undefined) return;
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-'));
    const s = start(privateDir(), 'polite');
    expect(await firstLine(s)).toBe('ready');
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-')).length).toBe(
      before.length + 1,
    );
    await s.stop({ graceMs: 2000, termMs: 2000 });
    await s.exited;
    expect(
      await waitFor(
        () =>
          readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-')).length === before.length,
      ),
    ).toBe(true);
    expect(activeServerCount()).toBe(0);
  });

  it('stop ends the server and its grandchild inside the sandbox, whatever it ignores', async () => {
    if (bin === undefined) return;
    const m = uniqueSleep().marker;
    markers.push(m);
    const s = start(privateDir(), 'grandchild', m);
    expect((await firstLine(s)).startsWith('gc:')).toBe(true);
    await s.stop({ graceMs: 30, termMs: 30 });
    await s.exited;
    expect(await waitFor(() => processesWith(m).length === 0, 4000)).toBe(true);
  });

  it('a sandbox that cannot wrap refuses the start: the server is never run without it', () => {
    const cwd = privateDir();
    // other test files start servers at the same time: only directories made by THIS call count
    const tmps = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-'));
    const before = new Set(tmps());
    const broken = {
      wrap: (): never => {
        throw new Error('no way');
      },
    };
    expect(() =>
      spawnServer({
        name: 'boxed',
        command: process.execPath,
        args: [script, 'polite'],
        cwd,
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
        mark: newChildMark(),
        sandbox: broken,
      }),
    ).toThrow(/sandbox/);
    expect(activeServerCount()).toBe(0);
    expect(tmps().filter((n) => !before.has(n))).toEqual([]);
  });
});
