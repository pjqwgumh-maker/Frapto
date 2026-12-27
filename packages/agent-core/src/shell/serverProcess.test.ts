// SPDX-License-Identifier: Apache-2.0
//
// spawnServer against a fake MCP server (src/mcp/fakeServer.ts): no network, no timing assertions (a test waits
// for what it expects: an exit, a line, a process that is gone), the stop waits are made short through the options.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { writeFakeServer } from '../mcp/fakeServer.js';
import { buildChildEnv } from './env.js';
import { newChildMark } from './marker.js';
import {
  ServerSpawnError,
  activeServerCount,
  killActiveServerGroups,
  killServerGroupsOf,
  spawnServer,
  type ServerProcess,
  type ServerSpawnOptions,
} from './serverProcess.js';
import { killAllWith, openFdCount, processesWith, uniqueSleep, waitFor } from './testsupport.js';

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

const linux = process.platform === 'linux';
const d = describe.skipIf(!linux);

let dir: string;
let script: string;
let cwd: string;
const live: ServerProcess[] = [];
const markers: string[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'frapto-srvtest-')));
  script = writeFakeServer(join(dir, 'bin'));
  cwd = join(dir, 'private');
  mkdirSync(cwd, { mode: 0o700 });
});
afterEach(async () => {
  for (const s of live.splice(0)) await s.stop({ graceMs: 20, termMs: 20 });
  killActiveServerGroups();
  for (const m of markers.splice(0)) killAllWith(m);
  rmSync(dir, { recursive: true, force: true });
});

const PATH = process.env['PATH'] ?? '/usr/bin:/bin';

function start(mode: string, arg?: string, o: Partial<ServerSpawnOptions> = {}): ServerProcess {
  const s = spawnServer({
    name: 'fake',
    command: process.execPath,
    args: arg === undefined ? [script, mode] : [script, mode, arg],
    cwd,
    env: { PATH },
    sandbox: undefined,
    mark: newChildMark(),
    ...o,
  });
  live.push(s);
  return s;
}

/** Reads stdout until `n` lines have arrived (or the stream ends); resolves with the lines. */
async function lines(s: ServerProcess, n: number): Promise<string[]> {
  let text = '';
  for await (const chunk of s.stdout) {
    text += Buffer.from(chunk).toString('utf8');
    if (text.split('\n').length - 1 >= n) break;
  }
  return text.split('\n').slice(0, n);
}

/** The grandchildren (not the fake server, whose command line holds the marker too). */
function grandchildren(m: string): number[] {
  return processesWith(m)
    .filter((p) => p.cmdline.includes(' -e '))
    .map((p) => p.pid);
}

function unique(): string {
  const u = uniqueSleep().marker;
  markers.push(u);
  return u;
}

d('what the server is given', () => {
  it("the server's environment holds only the allow list, the passthrough names and the literal env", async () => {
    const parent = {
      PATH,
      HOME: '/home/someone',
      PASSTHRU_NAME: 'passed',
      RELAY_TOKEN: 'canary-relay-token',
      ANTHROPIC_API_KEY: 'canary-anthropic-key',
      AWS_SECRET_ACCESS_KEY: 'canary-aws',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      LD_PRELOAD: '/tmp/evil.so',
    };
    const env = { ...buildChildEnv(parent, { passthrough: ['PASSTHRU_NAME'] }), LITERAL_X: 'lit' };
    const mark = newChildMark();
    const s = start('env', undefined, { env, mark });
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { env: Record<string, string> };
    expect(got.env['PASSTHRU_NAME']).toBe('passed');
    expect(got.env['LITERAL_X']).toBe('lit');
    expect(got.env['PATH']).toBe(PATH);
    const text = JSON.stringify(got.env);
    for (const canary of ['canary-relay-token', 'canary-anthropic-key', 'canary-aws', 'evil.so'])
      expect(text).not.toContain(canary);
    for (const name of ['RELAY_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'LD_PRELOAD'])
      expect(got.env).not.toHaveProperty(name);
  });

  it('FRAPTO_ variables and NODE_OPTIONS never reach the server (only the mark does)', async () => {
    const parent = {
      PATH,
      NODE_OPTIONS: '--require /tmp/evil.js',
      FRAPTO_RELAY_TOKEN: 'canary-frapto',
      FRAPTO_HOME: '/tmp/x',
    };
    const mark = newChildMark();
    const env = buildChildEnv(parent, { passthrough: ['FRAPTO_HOME'] });
    const s = start('env', undefined, { env, mark });
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { env: Record<string, string> };
    expect(got.env).not.toHaveProperty('NODE_OPTIONS');
    expect(Object.keys(got.env).filter((k) => k.startsWith('FRAPTO_'))).toEqual([
      'FRAPTO_CHILD_MARK',
    ]);
    expect(got.env['FRAPTO_CHILD_MARK']).toBe(mark);
  });

  it('a FRAPTO_ variable in the env it is given is dropped, and a forged mark is replaced by the real one', async () => {
    const mark = newChildMark();
    const s = start('env', undefined, {
      env: {
        PATH,
        FRAPTO_RELAY_TOKEN: 'canary-direct',
        FRAPTO_CHILD_MARK: 'not-the-mark',
        KEEP: 'yes',
      },
      mark,
    });
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { env: Record<string, string> };
    expect(JSON.stringify(got.env)).not.toContain('canary-direct');
    expect(got.env['FRAPTO_CHILD_MARK']).toBe(mark);
    expect(got.env['KEEP']).toBe('yes');
  });

  it('a mark that is not a mark starts nothing', () => {
    for (const mark of ['', 'x', 'ZZ'.repeat(16), `${'a'.repeat(32)}\n`]) {
      expect(() => start('polite', undefined, { mark })).toThrow(ServerSpawnError);
    }
    expect(activeServerCount()).toBe(0);
  });

  it('the working directory is the private directory, not the project', async () => {
    const project = join(dir, 'project');
    mkdirSync(project);
    const s = start('env');
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { cwd: string };
    expect(got.cwd).toBe(cwd);
    expect(got.cwd).not.toBe(project);
  });

  it('the arguments reach the server as they are, whatever they contain', async () => {
    const odd = ['$(touch pwned)', '; rm -rf /', 'a b \'c\' "d"', '--flag=*', ''];
    const s = start('env', undefined, { args: [script, 'env', ...odd] });
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { argv: string[] };
    expect(got.argv).toEqual(['env', ...odd]);
    expect(existsSync(join(cwd, 'pwned'))).toBe(false);
  });
});

d('which command may start', () => {
  it('a missing command is a ServerSpawnError with code enoent and no arguments in the message', () => {
    for (const command of ['/nonexistent/dir/server', 'no-such-server-binary']) {
      try {
        spawnServer({
          name: 'fake',
          command,
          args: ['--api-key=SECRET-ARG-VALUE', 'second-secret'],
          cwd,
          env: { PATH },
          sandbox: undefined,
          mark: newChildMark(),
        });
        expect.unreachable('it started');
      } catch (e) {
        expect(e).toBeInstanceOf(ServerSpawnError);
        expect((e as ServerSpawnError).code).toBe('enoent');
        expect((e as Error).message).not.toContain('SECRET-ARG-VALUE');
        expect((e as Error).message).not.toContain('second-secret');
      }
    }
    expect(activeServerCount()).toBe(0);
  });

  it('a file that is not executable is eacces', () => {
    const f = join(dir, 'plain');
    writeFileSync(f, '#!/bin/sh\n', { mode: 0o600 });
    try {
      start('polite', undefined, { command: f, args: [] });
      expect.unreachable('it started');
    } catch (e) {
      expect((e as ServerSpawnError).code).toBe('eacces');
    }
    expect(activeServerCount()).toBe(0);
  });

  it('a working directory that does not exist starts nothing', () => {
    try {
      start('polite', undefined, { cwd: join(dir, 'nope') });
      expect.unreachable('it started');
    } catch (e) {
      expect(e).toBeInstanceOf(ServerSpawnError);
      expect((e as ServerSpawnError).code).toBe('cwd');
    }
  });

  describe('a relative command never runs a program of the project', () => {
    let project: string;
    beforeEach(() => {
      project = join(dir, 'project');
      mkdirSync(join(project, 'sub'), { recursive: true });
      for (const f of [join(project, 'tool'), join(project, 'sub', 'tool')]) {
        writeFileSync(f, `#!/bin/sh\necho ran > ${JSON.stringify(join(dir, 'ran'))}\n`);
        chmodSync(f, 0o755);
      }
    });

    const refused = (o: Partial<ServerSpawnOptions>): void => {
      try {
        start('polite', undefined, o);
        expect.unreachable('it started');
      } catch (e) {
        expect(e).toBeInstanceOf(ServerSpawnError);
        expect((e as ServerSpawnError).code).toBe('relative_command');
      }
      expect(existsSync(join(dir, 'ran'))).toBe(false);
      expect(activeServerCount()).toBe(0);
    };

    it('./tool and sub/tool are refused, with the project as the working directory', () => {
      refused({ command: './tool', args: [], cwd: project });
      refused({ command: 'sub/tool', args: [], cwd: project });
      refused({ command: '../project/tool', args: [], cwd: project });
    });

    it('./tool is refused with the private directory too (there is nothing relative to run)', () => {
      writeFileSync(join(cwd, 'tool'), '#!/bin/sh\necho ran > ../ran\n', { mode: 0o755 });
      refused({ command: './tool', args: [] });
    });

    it('a bare name found only in the working directory itself, through a PATH entry, is refused', () => {
      refused({ command: 'tool', args: [], cwd: project, env: { PATH: `${project}:${PATH}` } });
    });

    it('a bare name is looked up in the absolute PATH entries only (`.` and empty ones are skipped)', () => {
      try {
        start('polite', undefined, {
          command: 'tool',
          args: [],
          cwd: project,
          env: { PATH: `.::sub:${PATH}` },
        });
        expect.unreachable('it started');
      } catch (e) {
        expect((e as ServerSpawnError).code).toBe('enoent'); // not found, and above all not run
      }
      expect(existsSync(join(dir, 'ran'))).toBe(false);
    });

    it('a bare name found in a directory outside the working directory is fine', async () => {
      const s = start('polite', undefined, {
        command: 'node',
        args: [script, 'polite'],
        env: { PATH: `${join(process.execPath, '..')}:${PATH}` },
        cwd: project,
      });
      expect((await lines(s, 1))[0]).toBe('ready');
    });

    it('with denyInside, a bare name found in an absolute PATH entry inside the project is refused although cwd is the private directory (review I2, A)', () => {
      refused({
        command: 'tool',
        args: [],
        env: { PATH: `${project}:${PATH}` },
        denyInside: [project],
      });
      refused({
        command: 'tool',
        args: [],
        env: { PATH: `${join(project, 'sub')}:${PATH}` },
        denyInside: [project],
      });
    });

    it('a PATH entry that is a symlink into the project, or a program that is one, is refused by its real path (D)', () => {
      const outside = join(dir, 'outside');
      mkdirSync(outside);
      symlinkSync(project, join(dir, 'linkdir'));
      symlinkSync(join(project, 'tool'), join(outside, 'tool'));
      refused({
        command: 'tool',
        args: [],
        env: { PATH: `${join(dir, 'linkdir')}:${PATH}` },
        denyInside: [project],
      });
      refused({
        command: 'tool',
        args: [],
        env: { PATH: `${outside}:${PATH}` },
        denyInside: [project],
      });
      // denyInside is compared by real path too: a root given as a symlink
      refused({
        command: 'tool',
        args: [],
        env: { PATH: `${project}:${PATH}` },
        denyInside: [join(dir, 'linkdir')],
      });
    });

    it('a directory whose name only starts like the project is not inside it (the separator rule)', async () => {
      const sibling = join(dir, 'project-two');
      mkdirSync(sibling);
      const s = start('polite', undefined, {
        command: 'node',
        args: [script, 'polite'],
        env: { PATH: `${join(process.execPath, '..')}:${PATH}` },
        cwd: project,
        denyInside: [join(dir, 'proj')],
      });
      expect((await lines(s, 1))[0]).toBe('ready');
      writeFileSync(join(sibling, 'tool2'), '#!/bin/sh\n', { mode: 0o755 });
      const t = start('polite', undefined, {
        command: 'tool2',
        args: [],
        env: { PATH: `${sibling}:${PATH}` },
        cwd: project,
        denyInside: [project],
      });
      await t.exited;
    });

    it('the working directory given through a symlink still guards (its real path is compared)', () => {
      symlinkSync(project, join(dir, 'projlink'));
      refused({
        command: 'tool',
        args: [],
        cwd: join(dir, 'projlink'),
        env: { PATH: `${project}:${PATH}` },
      });
    });

    it('relative, empty and . entries are not in the PATH the server gets, and `.` finds nothing even from inside the directory (J, K)', async () => {
      const before = process.cwd();
      process.chdir(project);
      try {
        for (const rel of ['.', '', 'sub', './sub']) {
          try {
            start('polite', undefined, {
              command: 'tool',
              args: [],
              cwd: project,
              env: { PATH: `${rel}:${PATH}` },
            });
            expect.unreachable('it started');
          } catch (e) {
            expect((e as ServerSpawnError).code).toBe('enoent');
          }
        }
      } finally {
        process.chdir(before);
      }
      expect(existsSync(join(dir, 'ran'))).toBe(false);
      const s = start('env', undefined, {
        cwd: project,
        env: { PATH: `.::sub:/usr/bin:./x:/bin:` },
      });
      const got = JSON.parse((await lines(s, 1))[0] ?? '') as { env: Record<string, string> };
      expect(got.env['PATH']).toBe('/usr/bin:/bin');
    });

    it('a non-executable file earlier in PATH does not hide an executable one later (S37)', async () => {
      const a = join(dir, 'a');
      mkdirSync(a);
      writeFileSync(join(a, 'node'), 'not a program', { mode: 0o644 });
      const s = start('polite', undefined, {
        command: 'node',
        args: [script, 'polite'],
        env: { PATH: `${a}:${join(process.execPath, '..')}` },
      });
      expect((await lines(s, 1))[0]).toBe('ready');
    });

    it('an absolute path is used as it is, even inside the working directory (the person wrote it)', async () => {
      const f = join(project, 'tool');
      writeFileSync(f, `#!/bin/sh\necho ran > ${JSON.stringify(join(dir, 'ran'))}\n`);
      const s = start('polite', undefined, { command: f, args: [], cwd: project });
      await s.exited;
      expect(existsSync(join(dir, 'ran'))).toBe(true);
    });
  });
});

d('stopping', () => {
  it('stop closes stdin first and a polite server exits without a signal', async () => {
    const s = start('polite');
    expect((await lines(s, 1))[0]).toBe('ready');
    await s.stop({ graceMs: 5000, termMs: 5000 });
    expect(await s.exited).toMatchObject({ code: 0, signal: null });
    expect(activeServerCount()).toBe(0);
  });

  it('a server that ignores stdin EOF is terminated and then killed', async () => {
    const eof = start('ignore-eof');
    await lines(eof, 1);
    await eof.stop({ graceMs: 30, termMs: 5000 });
    expect(await eof.exited).toMatchObject({ code: null, signal: 'SIGTERM' });

    const stubborn = start('ignore-term');
    await lines(stubborn, 1);
    await stubborn.stop({ graceMs: 30, termMs: 30 });
    expect(await stubborn.exited).toMatchObject({ code: null, signal: 'SIGKILL' });
    expect(activeServerCount()).toBe(0);
  });

  it("a server's grandchild in the same group dies with it", async () => {
    const m = unique();
    const s = start('grandchild', m);
    await lines(s, 1);
    expect(grandchildren(m)).toHaveLength(1);
    await s.stop({ graceMs: 20, termMs: 20 });
    expect(await waitFor(() => processesWith(m).length === 0)).toBe(true);
  });

  it('a grandchild that a server leaves behind when it exits on its own is ended too', async () => {
    const m = unique();
    const s = start('orphan', m);
    await s.exited;
    expect(await waitFor(() => processesWith(m).length === 0)).toBe(true);
    expect(activeServerCount()).toBe(0);
  });

  it('stop twice, and stop after the server exited, resolve and end nothing twice', async () => {
    const s = start('ignore-term');
    await lines(s, 1);
    const a = s.stop({ graceMs: 20, termMs: 20 });
    const b = s.stop({ graceMs: 20, termMs: 20 });
    expect(b).toBe(a);
    await a;
    await s.stop();
    expect(await s.exited).toMatchObject({ signal: 'SIGKILL' });
    expect(activeServerCount()).toBe(0);
  });

  it('stop right after the start leaves nothing, even before the server wrote a byte', async () => {
    const m = unique();
    for (let i = 0; i < 5; i++) {
      const s = start('grandchild', m);
      await s.stop({ graceMs: 1, termMs: 1 });
      await s.exited;
    }
    expect(await waitFor(() => processesWith(m).length === 0, 4000)).toBe(true);
    expect(activeServerCount()).toBe(0);
  });

  it('stop resolves for a server that has already crashed', async () => {
    const s = start('crash');
    expect(await s.exited).toMatchObject({ code: 3, signal: null });
    await s.stop();
    expect(activeServerCount()).toBe(0);
  });
});

d('the registry', () => {
  it('killServerGroupsOf ends only the servers of that owner', async () => {
    const mine = {};
    const other = {};
    const m1 = unique();
    const m2 = unique();
    const a = start('grandchild', m1, { owner: mine });
    const b = start('grandchild', m2, { owner: other });
    await lines(a, 1);
    await lines(b, 1);
    expect(activeServerCount()).toBe(2);
    killServerGroupsOf(mine);
    expect(await a.exited).toMatchObject({ signal: 'SIGKILL' });
    expect(await waitFor(() => processesWith(m1).length === 0)).toBe(true);
    expect(grandchildren(m2)).toHaveLength(1);
    expect(activeServerCount()).toBe(1);
    expect(b.pid).toBeGreaterThan(0);
    killActiveServerGroups();
    expect(await b.exited).toMatchObject({ signal: 'SIGKILL' });
    expect(await waitFor(() => processesWith(m2).length === 0)).toBe(true);
    expect(activeServerCount()).toBe(0);
  });

  it('a server with no owner is only ended by killActiveServerGroups', async () => {
    const s = start('hold');
    await lines(s, 1);
    killServerGroupsOf({});
    expect(activeServerCount()).toBe(1);
    killActiveServerGroups();
    expect(await s.exited).toMatchObject({ signal: 'SIGKILL' });
  });

  it('a server that ended by itself is no longer registered', async () => {
    const s = start('crash');
    await s.exited;
    expect(await waitFor(() => activeServerCount() === 0)).toBe(true);
  });
});

d('standard error and standard output', () => {
  it('the stderr tail keeps the last 8 KiB only', async () => {
    const s = start('stderr', String(1024 * 1024));
    await lines(s, 2); // ready, done
    await s.stop({ graceMs: 2000, termMs: 2000 });
    const tail = s.stderrTail();
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(8 * 1024);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(8 * 1024 - 200);
    expect(tail.endsWith('x\n') || tail.endsWith('x')).toBe(true);
  });

  it('the stderr tail is the END of what was written: numbered lines show a late start and the last line', async () => {
    const count = 12_000; // 10 bytes a line, about 117 KiB: several reads, far more than the ring
    const all = Array.from({ length: count }, (_, i) => `L${String(i).padStart(7, '0')}\n`).join(
      '',
    );
    const s = start('stderr-text', JSON.stringify(all));
    await lines(s, 1);
    await s.stop({ graceMs: 2000, termMs: 2000 });
    const rows = s
      .stderrTail()
      .split('\n')
      .filter((l) => l !== '');
    expect(rows.at(-1)).toBe(`L${String(count - 1).padStart(7, '0')}`);
    const first = Number((rows[1] ?? '').slice(1)); // rows[0] may be cut
    expect(first).toBeGreaterThan(count - 1000);
    for (let i = 1; i < rows.length; i++)
      expect(Number((rows[i] ?? '').slice(1))).toBe(first + i - 1);
  });

  it('an escape that never ends does not blank the text after it', async () => {
    const s = start(
      'stderr-text',
      JSON.stringify(`before\n\u001b]0;never ended ${'z'.repeat(2000)}\nafter line\n`),
    );
    await lines(s, 1);
    await s.stop({ graceMs: 2000, termMs: 2000 });
    expect(s.stderrTail()).toContain('before');
    expect(s.stderrTail()).toContain('after line');
  });

  it('a server that writes a lot to stderr and nothing else does not block', async () => {
    const s = start('stderr', String(8 * 1024 * 1024));
    expect(await lines(s, 2)).toEqual(['ready', 'done']);
    await s.stop({ graceMs: 2000, termMs: 2000 });
    expect(await s.exited).toMatchObject({ code: 0 });
  });

  it('the stderr tail is text: escape sequences and control characters are gone, bidi marks too', async () => {
    const evil =
      'a\u001b[31mred\u001b[0m\u001b]0;title\u0007b\u0000c\u0085d\u202eevil\u2066e\r\nok';
    const s = start('stderr-text', JSON.stringify(evil));
    await lines(s, 1);
    await s.stop({ graceMs: 2000, termMs: 2000 });
    const tail = s.stderrTail();
    expect(tail).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
    expect(tail).toContain('red');
    expect(tail).toContain('ok');
  });

  it('a multi-byte character cut at the start of the ring does not leave a broken one', async () => {
    const s = start('stderr-text', JSON.stringify('é'.repeat(6000)));
    await lines(s, 1);
    await s.stop({ graceMs: 2000, termMs: 2000 });
    const tail = s.stderrTail();
    expect(tail).not.toContain('\uFFFD');
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(8 * 1024);
  });

  it('stdout is capped when asked: the server is ended and exited says why', async () => {
    const s = start('stdout', String(4 * 1024 * 1024), { maxStdoutBytes: 64 * 1024 });
    let got = 0;
    for await (const c of s.stdout) got += (c as Uint8Array).length;
    const r = await s.exited;
    expect(r.outputLimit).toBe(true);
    expect(got).toBeLessThanOrEqual(64 * 1024);
    expect(activeServerCount()).toBe(0);
  });

  it('write reaches the server, line by line', async () => {
    const s = start('echo');
    expect(s.write(Buffer.from('hello\nworld\n'))).toBeTypeOf('boolean');
    expect(await lines(s, 2)).toEqual(['echo:hello', 'echo:world']);
  });

  it('write to a server that has gone is not an error, drain resolves false and the host does not crash', async () => {
    const uncaught: unknown[] = [];
    const on = (e: unknown): number => uncaught.push(e);
    process.on('uncaughtException', on);
    try {
      const s = start('crash');
      await s.exited;
      const big = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 5; i++) s.write(big);
      expect(await s.drain()).toBe(false);
      expect(s.write(Buffer.from('x'))).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off('uncaughtException', on);
    }
    expect(uncaught).toEqual([]);
  });

  it('write to a server that closed its input (EPIPE while it runs) is not a crash either', async () => {
    const uncaught: unknown[] = [];
    const on = (e: unknown): number => uncaught.push(e);
    process.on('uncaughtException', on);
    try {
      const s = start('deaf');
      await lines(s, 1);
      await new Promise((r) => setTimeout(r, 50)); // the server closes its end right after it printed
      const big = Buffer.alloc(256 * 1024, 0x61);
      for (let i = 0; i < 4; i++) s.write(big);
      expect(await s.drain()).toBe(false);
      expect(s.write(Buffer.from('x'))).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off('uncaughtException', on);
    }
    expect(uncaught).toEqual([]);
  });

  it('endStdin ends the input of a polite server', async () => {
    const s = start('polite');
    await lines(s, 1);
    s.endStdin();
    expect(await s.exited).toMatchObject({ code: 0 });
  });
});

d('a start that fails after it began', () => {
  it('an interpreter that is missing is reported through exited, with no process and nothing registered', async () => {
    const f = join(dir, 'broken');
    writeFileSync(f, '#!/nonexistent/interpreter\n', { mode: 0o755 });
    const s = start('polite', undefined, { command: f, args: [] });
    const r = await s.exited;
    expect(r.code).toBeNull();
    expect(r.spawnError).toBeInstanceOf(ServerSpawnError);
    expect(r.spawnError?.code).toBe('enoent');
    await s.stop();
    expect(activeServerCount()).toBe(0);
    expect(s.write(Buffer.from('x'))).toBe(false);
  });

  it('no temporary directory of a server is left behind after a failed or finished start', async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-'));
    const f = join(dir, 'broken');
    writeFileSync(f, '#!/nonexistent/interpreter\n', { mode: 0o755 });
    await start('polite', undefined, { command: f, args: [] }).exited;
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-srv-'));
    expect(after).toEqual(before);
  });
});

d('review round: guards, teardown and process sets', () => {
  it('entries that cannot be environment entries are dropped, and FRAPTO_ is matched in any case (S2, S5b, S65-S67)', async () => {
    const env = {
      PATH,
      OK: 'fine',
      'A=B': 'bad-key',
      frapto_lower: 'x',
      Frapto_Mixed: 'x',
      NUL_VALUE: 'a\0b',
      NOT_TEXT: 5 as unknown as string,
      'NUL\0KEY': 'x',
    } as NodeJS.ProcessEnv;
    const s = start('env', undefined, { env });
    const got = JSON.parse((await lines(s, 1))[0] ?? '') as { env: Record<string, string> };
    expect(got.env['OK']).toBe('fine');
    for (const k of [
      'A=B',
      'frapto_lower',
      'Frapto_Mixed',
      'NUL_VALUE',
      'NOT_TEXT',
      'NUL\0KEY',
      'A',
    ])
      expect(got.env).not.toHaveProperty(k);
  });

  it('a command or an argument that is not text starts nothing', () => {
    for (const o of [
      { command: 5 as unknown as string },
      { command: 'a\0b' },
      { args: [5 as unknown as string] },
      { args: 'x' as unknown as string[] },
    ]) {
      try {
        start('polite', undefined, { name: 'n', ...o });
        expect.unreachable('it started');
      } catch (e) {
        expect(e).toBeInstanceOf(ServerSpawnError);
      }
    }
    expect(activeServerCount()).toBe(0);
  });

  it('a start that fails after the sandbox made its directory removes the directory (S68)', () => {
    let made = '';
    expect(() =>
      start('polite', undefined, {
        sandbox: {
          wrap: (tmp) => {
            made = tmp;
            return { file: 'bad\0file', argv: [] };
          },
        },
      }),
    ).toThrow(ServerSpawnError);
    expect(made).not.toBe('');
    expect(existsSync(made)).toBe(false);
    expect(activeServerCount()).toBe(0);
  });

  it('a huge grace is clamped to a timer that works: stop is still pending after a moment, then killed (S30)', async () => {
    const s = start('ignore-eof');
    await lines(s, 1);
    const stopped = s.stop({ graceMs: 1e12, termMs: 20 });
    const early = await Promise.race([
      stopped.then(() => 'stopped'),
      new Promise<string>((r) => setTimeout(() => r('waiting'), 400)),
    ]);
    expect(early).toBe('waiting');
    killActiveServerGroups();
    await stopped;
  });

  it('no descriptor outlives a stopped server, also one whose output nobody read (S44b, S45)', async () => {
    const before = openFdCount();
    const s = start('stderr', String(256 * 1024));
    await waitFor(() => s.pid !== undefined);
    await s.stop({ graceMs: 20, termMs: 20 });
    await s.exited;
    expect(await waitFor(() => openFdCount() <= before)).toBe(true);
  });

  it.skipIf(spawnSync('python3', ['-c', '0']).status !== 0)(
    "a descendant in its own process group but the server's session is ended when the server ends (sid branch)",
    async () => {
      const m = unique();
      const py = `import os,time\nos.setpgid(0,0)\ntime.sleep(${m})`;
      const s = start('polite', undefined, {
        command: '/bin/sh',
        args: ['-c', `python3 -c '${py}' & sleep 0.5`],
      });
      await s.exited;
      expect(await waitFor(() => processesWith(m).length === 0)).toBe(true);
    },
  );
});
