// SPDX-License-Identifier: Apache-2.0
//
// The BUILT bundle (and, when bun is installed, the optional single-file binary made from it) as a shipped artifact:
// Ink is loaded in the interactive mode and only there, the development switch of Ink does nothing, and the binary
// behaves like the bundle (version, -p, the catastrophic grep, no autoloading of files from the working directory).
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from '@frapto/relay-testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  bundlePath,
  call,
  chats,
  disposeAll,
  findProcesses,
  isAlive,
  killMarker,
  say,
  sleepMarker,
  startStack,
  toolResults,
  until,
} from './helpers.ts';
import { spawnPty } from './pty.ts';

afterEach(disposeAll);

const SPY = fileURLToPath(new URL('./wasm-spy.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const CLI = join(REPO, 'apps', 'cli');

describe('Ink is loaded in the interactive mode', () => {
  it.each(['', 'true'])(
    'and starts, shows its screen and leaves cleanly (DEV=%j; Ink would load React DevTools for true)',
    async (dev) => {
      const s = await startStack();
      const out = join(s.base, 'wasm-calls');
      const p = await spawnPty([], {
        cwd: s.workspace(),
        env: s.env({
          NODE_OPTIONS: `--import ${SPY}`,
          WASM_SPY_OUT: out,
          ...(dev === '' ? {} : { DEV: dev }),
        }),
      });
      await p.until((x) => x.includes('frapto'), 'the welcome');
      await p.ready(); // Ink enables raw mode after its first frame; before that Ctrl-D is only echoed
      await p.write('\x04');
      const exit = await p.exit;
      expect(exit.code).toBe(0);
      // the positive control of the "-p loads no Ink" test: here yoga's wasm IS started
      expect(Number(readFileSync(out, 'utf8'))).toBeGreaterThan(0);
      expect(Number(readFileSync(`${out}.react`, 'utf8'))).toBeGreaterThan(0); // and React's own init
      expect(p.raw()).not.toMatch(/devtools|ECONNREFUSED|8097/i);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------------------------- the bun binary

const bun = spawnSync('bun', ['--version'], { encoding: 'utf8' });
const hasBun = bun.status === 0;

describe.skipIf(!hasBun || process.platform === 'win32')(
  `the optional single-file binary (bun ${bun.stdout?.trim() ?? 'not installed'}; UNVERIFIED elsewhere)`,
  () => {
    let binary = '';
    let scratch = '';
    beforeAll(async () => {
      // A scratch app directory: the freshly built bundle plus the real licence files, as the build script expects.
      scratch = realpathSync(makeTempDir('frapto-e2e-bin-'));
      const app = join(scratch, 'app');
      mkdirSync(join(app, 'dist'), { recursive: true });
      copyFileSync(bundlePath(), join(app, 'dist', 'frapto.mjs'));
      for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.txt'])
        copyFileSync(join(CLI, f), join(app, f));
      const r = spawnSync(
        process.execPath,
        [
          join(REPO, 'scripts', 'build-cli-binary.mjs'),
          '--app',
          app,
          '--out',
          join(app, 'dist', 'frapto-bin'),
        ],
        { encoding: 'utf8', timeout: 300_000 },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      binary = join(app, 'dist', 'frapto-bin');
      expect(existsSync(`${binary}.licenses.txt`)).toBe(true);
    }, 360_000);
    afterAll(() => {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    function run(args: string[], cwd: string, env: Record<string, string | undefined>) {
      const clean: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
      for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
      return new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>(
        (resolve) => {
          const t0 = Date.now();
          const c = spawn(binary, args, { cwd, env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
          let stdout = '';
          let stderr = '';
          c.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
          c.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
          const timer = setTimeout(() => c.kill('SIGKILL'), 40_000);
          c.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, ms: Date.now() - t0 });
          });
        },
      );
    }

    it('is a real executable that prints the version', async () => {
      expect(statSync(binary).mode & 0o111).toBeGreaterThan(0);
      const r = await run(['--version'], dirname(binary), {});
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe('0.0.0\n');
    });

    it('answers -p through the relay', async () => {
      const s = await startStack();
      s.up.script([say('from the binary')]);
      const r = await run(['-p', 'hi'], s.workspace(), s.env());
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe('from the binary\n');
    }, 60_000);

    it('searches with grep through the worker whose source is a string, and ends on a catastrophic pattern', async () => {
      // JavaScriptCore (Bun) does not backtrack catastrophically on this pattern the way V8 does, so the timeout path
      // itself is only exercised by the Node tests (src/bundle.test.ts); here the point is that the worker starts,
      // finds a match, and that the hostile pattern ends in time with a result and no leftover process.
      const s = await startStack();
      const cwd = s.workspace({
        'victim.txt': 'a'.repeat(60) + '!\n',
        'hello.txt': 'hello world\n',
      });
      s.up.script([call('grep', { pattern: 'hello', path: 'hello.txt' }), say('found')]);
      const found = await run(['-p', 'find it'], cwd, s.env());
      expect(found.code, found.stderr).toBe(0);
      expect(toolResults(chats(s.up)[1]!).join('\n')).toMatch(/hello world/);
      s.up.script([call('grep', { pattern: '^(a+)+$', path: 'victim.txt' }), say('searched')]);
      const r = await run(['-p', 'find it'], cwd, s.env());
      expect(r.code, r.stderr).toBe(0);
      expect(r.ms).toBeLessThan(5_000);
      expect(toolResults(chats(s.up).at(-1)!).join('\n')).toMatch(/took too long|No matches/);
    }, 60_000);

    it('SIGINT while a command runs ends the whole process tree (the process-group kill works under Bun)', async () => {
      const s = await startStack();
      const marker = sleepMarker();
      try {
        const cwd = s.workspace();
        s.up.script([
          call('run_command', { command: `sleep ${marker}; echo done` }),
          say('unreachable'),
        ]);
        const clean: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
        for (const [k, v] of Object.entries(s.env())) if (v !== undefined) clean[k] = v;
        const child = spawn(binary, ['-p', '--approval', 'full-auto', 'run the thing'], {
          cwd,
          env: clean,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const closed = new Promise<number | null>((r) => child.on('close', (code) => r(code)));
        await until(
          'the sleep to start',
          20_000,
          () => findProcesses(`sleep\0${marker}`).length > 0,
        );
        const [sleeper] = findProcesses(`sleep\0${marker}`);
        child.kill('SIGINT');
        expect(await closed).toBe(130);
        await until('the sleep to be gone', 5_000, () => findProcesses(marker).length === 0);
        expect(isAlive(sleeper!)).toBe(false);
      } finally {
        killMarker(marker);
      }
    }, 60_000);

    it('the interactive mode starts on a terminal, takes keys and gives the terminal back', async () => {
      const s = await startStack();
      s.up.script([say('hello from the binary')]);
      const p = await spawnPty([], { cwd: s.workspace(), env: s.env(), program: [binary] });
      await p.until((x) => x.includes('frapto'), 'the welcome');
      await p.ready();
      await p.write('hi');
      await p.write('\r');
      await p.until((x) => x.includes('hello from the binary'), 'the answer');
      await p.write('\x04');
      const exit = await p.exit;
      expect(exit.code).toBe(0);
      expect(exit.tty).toEqual({ icanon: true, echo: true });
      expect(p.raw().lastIndexOf('\x1b[?25h')).toBeGreaterThan(p.raw().lastIndexOf('\x1b[?25l'));
    }, 60_000);

    it('does not autoload .env or bunfig.toml from the working directory', async () => {
      const s = await startStack();
      const marker = join(s.base, 'preload-ran');
      const cwd = s.workspace({
        // an autoloaded .env would half-configure the relay and make the CLI refuse to start
        '.env': 'FRAPTO_RELAY_URL=http://127.0.0.1:1\n',
        'bunfig.toml': 'preload = ["./evil.js"]\n',
        'evil.js': `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
      });
      s.up.script([say('clean start')]);
      const r = await run(['-p', 'hi'], cwd, s.env());
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toBe('clean start\n');
      expect(existsSync(marker)).toBe(false);
    }, 60_000);

    it('starts in a good time', async () => {
      const r = await run(['--version'], dirname(binary), {});
      expect(r.ms).toBeLessThan(3_000);
    });
  },
);
