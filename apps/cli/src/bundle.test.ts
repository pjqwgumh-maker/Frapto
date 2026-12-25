// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeRelay, makeTempDir } from '@frapto/relay-testkit';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pkg from '../package.json';

// Builds the real bundle (same vite.config.ts as `pnpm build:cli`) into a scratch
// directory and runs it with node: the entry point must work however it is started.
const root = fileURLToPath(new URL('..', import.meta.url));
let scratch = '';
let bundle = '';

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'frapto-bundle-test-'));
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'silent',
    build: { outDir: join(scratch, 'out'), emptyOutDir: true },
  });
  bundle = join(scratch, 'out', 'frapto.mjs');
}, 60_000);

afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function node(args: string[]) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20_000 });
}

describe('dist/frapto.mjs', () => {
  it('prints the version when run directly', () => {
    const r = node([bundle, '--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${pkg.version}\n`);
    expect(r.stderr).toBe('');
  });

  it('prints the version when run through a symlink (how npm installs a bin)', () => {
    const link = join(scratch, 'frapto-link');
    symlinkSync(bundle, link);
    const r = node([link, '--version']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${pkg.version}\n`);
  });

  it('starts with a node shebang', () => {
    expect(readFileSync(bundle, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('never exits 0 silently when it cannot tell how it was started', () => {
    // Imported from `node -e`, process.argv[1] is not the bundle. An entry guard
    // based on argv[1] would do nothing and exit 0; the bin must always run.
    const r = node(['--input-type=module', '-e', `import(${JSON.stringify(`file://${bundle}`)})`]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('frapto:');
  });

  it('rejects unknown arguments and extra arguments with exit 2 and no echo', () => {
    const extra = node([bundle, '--version', 'extra']);
    expect(extra.status).toBe(2);
    const secret = node([bundle, '--token=hunter2-not-a-real-secret']);
    expect(secret.status).toBe(2);
    expect(secret.stdout + secret.stderr).not.toContain('hunter2');
    expect(node([bundle]).status).toBe(2);
  });

  it('does not bundle the test helpers or the fake relay', () => {
    const text = readFileSync(bundle, 'utf8');
    for (const word of ['startFakeRelay', 'relay-testkit', 'startHarness', 'frapto-cli-test-'])
      expect(text).not.toContain(word);
  });

  it('does not embed the whole package.json (scripts, dependency lists)', () => {
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toContain('devDependencies');
    expect(text).not.toContain('"scripts"');
    expect(text).not.toContain('package_default');
    expect(text).toContain(pkg.version);
  });
});

// The real bundle, spawned, against the fake relay: what the in-process tests cannot show (the entry file, the
// process's own signal handling, its exit code).
describe('dist/frapto.mjs against a fake relay', () => {
  const children: ChildProcess[] = [];
  afterAll(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  });

  function run(env: Record<string, string>, args: string[], cwd: string) {
    const child = spawn(process.execPath, [bundle, ...args], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '', LANG: 'C', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    const done = new Promise<{
      code: number | null;
      signal: string | null;
      out: string;
      err: string;
    }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal, out, err }));
    });
    return { child, done };
  }

  async function setup() {
    const base = realpathSync(makeTempDir('frapto-bundle-run-'));
    const home = join(base, 'home');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    const relay = await startFakeRelay();
    await relay.writeDiscovery(home);
    return {
      base,
      work,
      relay,
      env: { FRAPTO_HOME: home },
      cleanup: async () => {
        await relay.stop();
        rmSync(base, { recursive: true, force: true });
      },
    };
  }

  it('-p prints the answer on stdout, nothing else, exit 0, and no token anywhere', async () => {
    const s = await setup();
    try {
      s.relay.script([{ kind: 'text', text: 'bundled answer' }]);
      const r = await run(s.env, ['-p', 'hi'], s.work).done;
      expect(r.code).toBe(0);
      expect(r.out).toBe('bundled answer\n');
      expect(r.err).not.toContain(s.relay.token);
      expect(r.out).not.toContain(s.relay.token);
    } finally {
      await s.cleanup();
    }
  }, 30_000);

  it('with no relay running: exit 3, an actionable message on stderr, nothing on stdout', async () => {
    const base = realpathSync(makeTempDir('frapto-bundle-norelay-'));
    try {
      mkdirSync(join(base, 'work'));
      const r = await run({ FRAPTO_HOME: join(base, 'home') }, ['-p', 'hi'], join(base, 'work'))
        .done;
      expect(r.code).toBe(3);
      expect(r.out).toBe('');
      expect(r.err).toContain('frapto-relay serve');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('SIGINT while a request is in flight: exit 130 and the request is closed', async () => {
    const s = await setup();
    try {
      s.relay.script([{ kind: 'hang' }]);
      const { child, done } = run(s.env, ['-p', 'hi'], s.work);
      const deadline = Date.now() + 15_000;
      while (s.relay.requests.length === 0 && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      expect(s.relay.requests.length).toBeGreaterThan(0);
      child.kill('SIGINT');
      const r = await done;
      expect(r.code).toBe(130);
      expect(r.out).toBe('');
      await expect
        .poll(() => s.relay.requests.every((q) => q.closed || q.aborted), { timeout: 5000 })
        .toBe(true);
    } finally {
      await s.cleanup();
    }
  }, 40_000);
});
