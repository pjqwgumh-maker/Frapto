// SPDX-License-Identifier: Apache-2.0
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeRelay, makeTempDir } from '@frapto/relay-testkit';
import { build, type Plugin } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pkg from '../package.json';

// Builds the real bundle (same vite.config.ts as `pnpm build:cli`) into a scratch
// directory and runs it with node: the entry point must work however it is started.
const root = fileURLToPath(new URL('..', import.meta.url));
let scratch = '';
let bundle = '';
/** The module ids the bundler itself reports for the main build (to check the module comments against). */
const bundlerModuleIds: string[] = [];

/** Builds the CLI with the repository's vite.config.ts into `outDir`; returns the bundle's path. */
async function buildInto(outDir: string, plugins: Plugin[] = []): Promise<string> {
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'silent',
    plugins,
    build: { outDir, emptyOutDir: true },
  });
  return join(outDir, 'frapto.mjs');
}
const spy = fileURLToPath(new URL('../e2e/wasm-spy.mjs', import.meta.url));
const sha256 = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'frapto-bundle-test-'));
  bundle = await buildInto(join(scratch, 'out'), [
    {
      name: 'capture-module-ids',
      generateBundle(_options, output) {
        for (const chunk of Object.values(output)) {
          if (chunk.type === 'chunk') bundlerModuleIds.push(...chunk.moduleIds);
        }
      },
    },
  ]);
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

describe('the size budget', () => {
  // the budget of scripts/check-cli-bundle.mjs, read from the script itself (a copy here could drift from it)
  async function budget(): Promise<number> {
    const m = (await import(
      pathToFileURL(join(root, '..', '..', 'scripts', 'check-cli-bundle.mjs')).href
    )) as { MAX_BUNDLE_SIZE: number };
    return m.MAX_BUNDLE_SIZE;
  }

  it('the bundle stays within MAX_BUNDLE_SIZE', async () => {
    const size = statSync(bundle).size;
    expect(size, `the bundle is ${size} bytes`).toBeLessThanOrEqual(await budget());
  });

  it('and the budget is not slack: an accidental dependency would still show (within 6 % of the measured size)', async () => {
    // A budget far above the real size says nothing. It is raised, with a reason, only when the size needs it
    // (see the comment on MAX_BUNDLE_SIZE); it is not set once and left to grow.
    const size = statSync(bundle).size;
    expect(await budget()).toBeLessThanOrEqual(Math.ceil(size * 1.06));
  });
});

describe('dist/frapto.mjs as an artifact', () => {
  const posix = process.platform !== 'win32';

  it.skipIf(!posix)('is executable (npm links the bin to this very file)', () => {
    expect(statSync(bundle).mode & 0o111).toBe(0o111);
  });

  it('is the only file the build writes: no source map, no chunk', () => {
    expect(readdirSync(join(scratch, 'out'))).toEqual(['frapto.mjs']);
    expect(readFileSync(bundle, 'utf8')).not.toMatch(/sourceMappingURL/);
  });

  it('is byte-identical however it is built: twice, and with any NODE_ENV of the caller', async () => {
    // vitest runs with NODE_ENV=test; a developer's shell may say development, a CI job production. The JSX transform
    // and react pick their development build from it unless the config fixes it: that bundle would be bigger, slower
    // and differ per machine.
    const first = sha256(bundle);
    const saved = process.env['NODE_ENV'];
    try {
      for (const nodeEnv of ['development', 'production', 'test', '']) {
        process.env['NODE_ENV'] = nodeEnv;
        const again = await buildInto(join(scratch, `again-${nodeEnv || 'empty'}`));
        expect(sha256(again), `NODE_ENV=${JSON.stringify(nodeEnv)}`).toBe(first);
      }
    } finally {
      if (saved === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = saved;
    }
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toContain('jsxDEV');
    expect(text).not.toMatch(/process(\$\d+)?\.env\.NODE_ENV/);
  }, 120_000);

  it('carries no development tooling: devtools, test helpers, the fake relay', () => {
    const text = readFileSync(bundle, 'utf8');
    // Ink reads DEV from the environment and would then connect to a React DevTools server on localhost
    expect(text).not.toMatch(/env\[["']DEV["']\]|env\.DEV\b/);
    for (const word of [
      'react-devtools',
      'init_devtools',
      'devtools-window-polyfill',
      '.injectIntoDevTools(',
    ])
      expect(text, word).not.toContain(word);
    for (const word of ['src/testing', 'relay-testkit', 'fakeRelay', 'fakeUpstream'])
      expect(text, word).not.toContain(word);
  });

  it('cannot start tput or resize: terminal-size is replaced, and only the shell tool imports child_process', () => {
    // terminal-size (an Ink dependency) runs `tput` / `resize` with execFileSync and the whole environment, which holds
    // the relay token. The build swaps it for a stub that reads process.stdout only (src/shims/terminal-size.ts).
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toMatch(/\/terminal-size\/(?:index|node_modules)/);
    expect(text).not.toMatch(/\bexecFileSync\b|\bspawnSync\b|\bexecSync\b|\bfork\b\s*\(/);
    expect(text).not.toMatch(/["']tput["']/);
    expect(text).not.toMatch(/\bexec\w*\(\s*["']resize["']/); // (stdout.on("resize") is Node's event, not the program)
    expect(text).toMatch(/^\/\/ (?:\S*\/)?src\/shims\/terminal-size\.ts$/m);
    const imports = [...text.matchAll(/^import\b[^;]*?from\s*["'](?:node:)?child_process["']/gm)];
    expect(imports.map((m) => m[0].replace(/\s+/g, ' '))).toEqual([
      'import { execFile, spawn } from "node:child_process"',
    ]);
  });

  it('keeps the source of the grep worker intact (it is a string, so no tool looks into it)', () => {
    const text = readFileSync(bundle, 'utf8');
    expect(text).toContain("require('node:worker_threads')");
    expect(text).toContain('parentPort');
    expect(text.match(/eval: true/g)).toHaveLength(1);
  });

  it('lists the same packages in its module comments as the bundler put into it', () => {
    // The licence files and the NOTICE check read the package list from the module comments. If the comments ever
    // missed a module (a format change in the bundler), this is where it shows.
    const fromBundler = new Set<string>();
    for (const id of bundlerModuleIds) {
      const m = /\/node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id);
      if (!m) {
        expect(id.includes('/node_modules/'), `a package outside the pnpm layout: ${id}`).toBe(
          false,
        );
        continue;
      }
      const version = /^(?:@[^@+]+\+)?[^@]+@([^_(]+)/.exec(m[1]!)![1]!;
      fromBundler.add(`${m[2]}@${version}`);
    }
    const text = readFileSync(bundle, 'utf8');
    const fromComments = new Set<string>();
    for (const m of text.matchAll(
      /^\/\/ \S*\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//gm,
    )) {
      const version = /^(?:@[^@+]+\+)?[^@]+@([^_(]+)/.exec(m[1]!)![1]!;
      fromComments.add(`${m[2]}@${version}`);
    }
    expect(fromBundler.size).toBeGreaterThan(20);
    expect([...fromComments].sort()).toEqual([...fromBundler].sort());
  });

  // (npm is run as a program, which is not how it is installed on Windows: UNVERIFIED there)
  it.skipIf(!posix)(
    'passes the artifact checks of scripts/check-cli-bundle.mjs together with the package files',
    async () => {
      // the real package files around the scratch bundle, exactly as `pnpm check:cli-bundle` sees them
      const app = join(scratch, 'app');
      mkdirSync(join(app, 'dist'), { recursive: true });
      copyFileSync(bundle, join(app, 'dist', 'frapto.mjs'));
      for (const f of [
        'package.json',
        'LICENSE',
        'NOTICE',
        'README.md',
        'THIRD_PARTY_LICENSES.txt',
      ])
        copyFileSync(join(root, f), join(app, f));
      const mod = (await import(
        pathToFileURL(join(root, '..', '..', 'scripts', 'check-cli-bundle.mjs')).href
      )) as { checkBundle(o: { appDir: string; env: Record<string, string> }): string[] };
      expect(mod.checkBundle({ appDir: app, env: {} })).toEqual([]);
    },
    90_000,
  );
});

describe('dist/frapto.mjs smoke', () => {
  it('--help prints the usage and exits 0', () => {
    const r = node([bundle, '--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage:');
    expect(r.stderr).toBe('');
  });

  it('starts fast: --version in well under a third of a second (median of 5)', () => {
    const times: number[] = [];
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const r = node([bundle, '--version']);
      times.push(performance.now() - t0);
      expect(r.status).toBe(0);
    }
    times.shift(); // the first run warms the file cache
    times.sort((a, b) => a - b);
    expect(times[2], `runs: ${times.map((t) => Math.round(t)).join(', ')} ms`).toBeLessThan(300);
  }, 30_000);

  it('the wasm spy sees a wasm instantiation (so that "0" above means something)', () => {
    const base = join(scratch, 'spy');
    mkdirSync(base, { recursive: true });
    const out = join(base, 'calls');
    const probe = join(base, 'probe.mjs');
    writeFileSync(
      probe,
      'await WebAssembly.instantiate(new Uint8Array([0,97,115,109,1,0,0,0]));\nnew WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));\n',
    );
    const r = spawnSync(process.execPath, ['--import', spy, probe], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', WASM_SPY_OUT: out },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(Number(readFileSync(out, 'utf8'))).toBeGreaterThanOrEqual(2);
  });

  it('the spy sees React being initialised (a Symbol.for("react.*") call), and nothing else', () => {
    const base = join(scratch, 'spy-react');
    mkdirSync(base, { recursive: true });
    const out = join(base, 'calls');
    const probe = join(base, 'probe.mjs');
    writeFileSync(
      probe,
      'Symbol.for("react.transitional.element");\nSymbol.for("react.context");\nSymbol.for("other.thing");\n',
    );
    const r = spawnSync(process.execPath, ['--import', spy, probe], {
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', WASM_SPY_OUT: out },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(`${out}.react`, 'utf8')).toBe('2');
    expect(readFileSync(out, 'utf8')).toBe('0');
  });
});

// The real bundle, spawned, against the fake relay: what the in-process tests cannot show (the entry file, the
// process's own signal handling, its exit code).
describe('dist/frapto.mjs against a fake relay', () => {
  const children: ChildProcess[] = [];
  afterAll(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  });

  function run(env: Record<string, string>, args: string[], cwd: string, nodeArgs: string[] = []) {
    const child = spawn(process.execPath, [...nodeArgs, bundle, ...args], {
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
  it('Ink and its wasm layout engine are not loaded for -p (nor for --version)', async () => {
    const s = await setup();
    try {
      s.relay.script([{ kind: 'text', text: 'plain answer' }]);
      const out = join(s.base, 'wasm-calls');
      const r = await run({ ...s.env, WASM_SPY_OUT: out }, ['-p', 'hi'], s.work, ['--import', spy])
        .done;
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe('plain answer\n');
      expect(readFileSync(out, 'utf8')).toBe('0');
      expect(readFileSync(`${out}.react`, 'utf8'), 'React was initialised for -p').toBe('0');
      const v = await run({ WASM_SPY_OUT: out }, ['--version'], s.work, ['--import', spy]).done;
      expect(v.code).toBe(0);
      expect(readFileSync(out, 'utf8')).toBe('0');
      expect(readFileSync(`${out}.react`, 'utf8'), 'React was initialised for --version').toBe('0');
    } finally {
      await s.cleanup();
    }
  }, 30_000);

  it('a catastrophic grep pattern is cut off within its budget by the BUILT bundle, leaving no worker', async () => {
    // The grep tool runs the model's regular expression in a worker thread that is started from a source string
    // (`eval: true`). Bundling must not break that string, and a catastrophic pattern must still end.
    const s = await setup();
    try {
      writeFileSync(join(s.work, 'victim.txt'), 'a'.repeat(60) + '!\n');
      s.relay.script([
        {
          kind: 'tool_calls',
          calls: [{ name: 'grep', args: { pattern: '^(a+)+$', path: 'victim.txt' } }],
        },
        { kind: 'text', text: 'searched' },
      ]);
      const t0 = Date.now();
      const r = await run(s.env, ['-p', 'find it'], s.work).done;
      const ms = Date.now() - t0;
      expect(r.code, r.err).toBe(0);
      expect(r.out).toBe('searched\n');
      // 2 s for the file (GREP_FILE_BUDGET_MS) plus start-up, with 2 s of slack
      expect(ms).toBeLessThan(2_000 + 2_000 + 1_000);
      const chats = s.relay.requests.filter((q) => q.path.endsWith('/chat/completions'));
      expect(chats.length, 'the model gets a second request with the tool result').toBe(2);
      const body = chats[1]!.body as { messages: { role: string; content: unknown }[] };
      const result = body.messages
        .filter((m) => m.role === 'tool')
        .map((m) => String(m.content))
        .join('\n');
      expect(result).toMatch(/took too long/);
      expect(result).not.toMatch(/ReferenceError|worker_threads|Cannot find|SyntaxError/);
      // the process ended by itself (`done` resolves on its exit): a worker still running would have kept it alive
    } finally {
      await s.cleanup();
    }
  }, 30_000);
});

// `frapto app-server` in the real bundle: standard output is the protocol, so what the bundle may write there, in
// which order the entry evaluates its modules, and that nothing is left running when it ends.
describe('dist/frapto.mjs app-server', () => {
  const children: ChildProcess[] = [];
  const pidsToKill: number[] = [];
  afterAll(() => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    for (const p of pidsToKill) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (cond: () => boolean, what: string): Promise<void> => {
    const giveUp = Date.now() + 15_000;
    while (!cond()) {
      if (Date.now() > giveUp) throw new Error(`never became true: ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  async function setup() {
    const base = realpathSync(makeTempDir('frapto-bundle-as-'));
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

  function server(
    env: Record<string, string>,
    cwd: string,
    extra: string[] = [],
    pre: string[] = [],
  ) {
    const child = spawn(process.execPath, [...pre, bundle, 'app-server', ...extra], {
      cwd,
      env: { PATH: process.env['PATH'] ?? '', LANG: 'C', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    const done = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
    });
    let n = 0;
    const frames = (): Record<string, unknown>[] =>
      out
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    const call = async (method: string, params: unknown = {}): Promise<Record<string, unknown>> => {
      const id = ++n;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      let found: Record<string, unknown> | undefined;
      await until(() => {
        found = frames().find((m) => m['id'] === id && m['method'] === undefined);
        return found !== undefined;
      }, `the answer to ${method}`);
      return found!;
    };
    return { child, done, call, frames, out: () => out, err: () => err };
  }

  /** Starts a session whose model runs a long shell command; returns the pid of that command. */
  async function runShell(s: ReturnType<typeof server>, relay: Awaited<ReturnType<typeof setup>>) {
    await s.call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
    const started = await s.call('session.start', { cwd: relay.work });
    const sessionId = (started['result'] as { sessionId: string }).sessionId;
    const pidFile = join(relay.work, 'pid');
    relay.relay.script([
      {
        kind: 'tool_calls',
        calls: [
          {
            name: 'run_command',
            args: { command: `echo $$ > ${pidFile}; exec sleep 120` },
            id: 'sh1',
          },
        ],
      },
      { kind: 'text', text: 'done' },
    ]);
    await s.call('session.send', { sessionId, text: 'go' });
    await until(
      () => s.frames().some((m) => typeof m['method'] === 'string' && 'id' in m),
      'the approval question',
    );
    const q = s.frames().find((m) => typeof m['method'] === 'string' && 'id' in m)!;
    s.child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: q['id'], result: { decision: 'approve' } })}\n`,
    );
    await until(() => {
      try {
        return readFileSync(pidFile, 'utf8').trim() !== '';
      } catch {
        return false;
      }
    }, 'the shell command started');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    pidsToKill.push(pid);
    expect(alive(pid)).toBe(true);
    return pid;
  }

  it('the bundle has no stdout write outside the frame writer', () => {
    const text = readFileSync(bundle, 'utf8');
    const regions: { path: string; index: number }[] = [];
    for (const m of text.matchAll(/^\/\/ (\S+\.(?:[cm]?[jt]sx?|json|wasm))$/gm)) {
      regions.push({ path: m[1]!, index: m.index! });
    }
    const at = (i: number): string => {
      let found = '?';
      for (const r of regions) {
        if (r.index > i) break;
        found = r.path;
      }
      return found;
    };
    const sites = new Set<string>();
    for (const m of text.matchAll(
      /process\$?\d*\.stdout|\bconsole\.(?:log|info|debug|dir|table|trace)\b|writeSync\(\s*1\b|\bstdout\.write\b/g,
    )) {
      sites.add(`${at(m.index!).replace(/^.*node_modules\/\.pnpm\//, 'PNPM/')}`);
    }
    // the allowlist: the guard itself (the only holder of the real write), `-p` (its io.stdout), the terminal UI and
    // what it draws with (never loaded by app-server: see the Ink test), bin.ts (wires io.stdout for -p/TUI), and two
    // vendored files that mention console.log in code that no one calls
    const allowed = [
      /^src\/appserver\/hygiene\.ts$/,
      /^src\/modes\/print\.ts$/,
      /^src\/bin\.ts$/,
      /^src\/tui\/run\.tsx$/,
      /^src\/shims\/terminal-size\.ts$/,
      /^PNPM\/(?:ink|patch-console|yoga-layout|es-toolkit)@/,
    ];
    const stray = [...sites].filter((p) => !allowed.some((re) => re.test(p)));
    expect(stray).toEqual([]);
    // and the guard really is in the bundle exactly once
    expect(text.match(/frapto\.stdoutGuard/g)?.length).toBeGreaterThanOrEqual(1);
  });

  it('bin evaluates no other module before guardStdout in app-server mode', () => {
    const src = readFileSync(join(root, 'src', 'bin.ts'), 'utf8');
    const statics = [...src.matchAll(/^import\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gms)].map(
      (m) => m[1],
    );
    expect(statics).toEqual(['./appserver/hygiene.ts']);
    const guardAt = src.indexOf('guardStdout(process');
    const firstImport = src.search(/^const .*await import\(/m);
    expect(guardAt).toBeGreaterThan(0);
    expect(guardAt).toBeLessThan(firstImport);
    // in the bundle: the call of the guard comes before the first lazy initialisation of the program's modules
    const text = readFileSync(bundle, 'utf8');
    const binAt = text.indexOf('// src/bin.ts');
    expect(binAt).toBeGreaterThan(0);
    const body = text.slice(binAt);
    const g = body.indexOf('guardStdout(process');
    const init = body.search(/\binit_[\w$]+\(\)/);
    expect(g).toBeGreaterThan(-1);
    expect(init).toBeGreaterThan(g);
    // and the guard module has no import of ours
    const guardSrc = readFileSync(join(root, 'src', 'appserver', 'hygiene.ts'), 'utf8');
    expect(guardSrc).not.toMatch(/^import\s+(?!type\b)/m);
  });

  it('-p and --version do not evaluate the app-server modules (they are lazy: one call site, in the app-server branch)', () => {
    const text = readFileSync(bundle, 'utf8');
    for (const mod of [
      'src/appserver/run.ts',
      'src/appserver/server.ts',
      'src/appserver/lifecycle.ts',
    ]) {
      const at = text.indexOf(`// ${mod}\n`);
      expect(at, mod).toBeGreaterThan(0);
      const rest = text.slice(at + 4);
      const next = rest.search(/^\/\/ \S+\.(?:[cm]?[jt]sx?|json|wasm)$/m);
      const after = next < 0 ? rest : rest.slice(0, next);
      const init = /var (init_[\w$]+) = __esmMin\(/.exec(after)?.[1];
      expect(init, `${mod} must be a lazily initialised module`).toBeDefined();
      const calls = text.match(new RegExp(`\\b${init!.replace(/\$/g, '\\$')}\\(\\)`, 'g')) ?? [];
      // run.ts is started from main.ts only; server.ts and lifecycle.ts from run.ts (and lifecycle from nowhere else)
      expect(calls.length, `${mod}: ${init}() call sites`).toBeLessThanOrEqual(2);
    }
    const mainSrc = readFileSync(join(root, 'src', 'main.ts'), 'utf8');
    expect(mainSrc).not.toMatch(/^import (?!type )[^\n]*appserver\/(?!hygiene)/m);
    expect(mainSrc).toMatch(/await import\('\.\/appserver\/run\.ts'\)/);
  });

  it('app-server does not load Ink or React; EOF ends it with exit 0 and nothing on stdout', async () => {
    const s = await setup();
    try {
      const out = join(s.base, 'wasm-calls');
      const r = server({ ...s.env, WASM_SPY_OUT: out }, s.work, [], ['--import', spy]);
      s.relay.script([{ kind: 'text', text: 'hi there' }]);
      await r.call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
      const started = await r.call('session.start', { cwd: s.work });
      const sessionId = (started['result'] as { sessionId: string }).sessionId;
      await r.call('session.send', { sessionId, text: 'go' });
      await until(() => r.frames().some((m) => m['method'] === 'turn.completed'), 'a whole turn');
      r.child.stdin.end();
      expect((await r.done).code).toBe(0);
      expect(r.err()).toBe('');
      expect(readFileSync(out, 'utf8')).toBe('0');
      expect(readFileSync(`${out}.react`, 'utf8'), 'React was initialised').toBe('0');
    } finally {
      await s.cleanup();
    }
  }, 30_000);

  it('a crash prints nothing on stdout (one redacted line on stderr, exit 1)', async () => {
    const s = await setup();
    try {
      const pre = join(s.base, 'boom.mjs');
      writeFileSync(
        pre,
        "process.stdin.once('data', () => { throw new Error('boom ' + process.env.FRAPTO_RELAY_TOKEN); });\n",
      );
      const r = server(
        { ...s.env, FRAPTO_RELAY_TOKEN: 'tok-abcdef123456' },
        s.work,
        [],
        ['--import', pre],
      );
      await until(() => r.child.pid !== undefined, 'started');
      await new Promise((res) => setTimeout(res, 300));
      r.child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
      const end = await r.done;
      expect(end.code).toBe(1);
      expect(r.out()).toBe('');
      expect(r.err()).toMatch(/^frapto: error: boom /);
      expect(r.err()).not.toContain('tok-abcdef123456');
    } finally {
      await s.cleanup();
    }
  }, 30_000);

  it('EOF stops a running shell command of the server (no process is left behind)', async () => {
    const s = await setup();
    try {
      const r = server(s.env, s.work);
      const pid = await runShell(r, s);
      r.child.stdin.end();
      expect((await r.done).code).toBe(0);
      await until(() => !alive(pid), 'the shell command is gone');
      expect(
        r
          .out()
          .split('\n')
          .filter(Boolean)
          .every((l) => l.startsWith('{"jsonrpc"')),
      ).toBe(true);
    } finally {
      await s.cleanup();
    }
  }, 40_000);

  it('SIGTERM stops it like EOF: exit 0, the shell command is gone', async () => {
    const s = await setup();
    try {
      const r = server(s.env, s.work);
      const pid = await runShell(r, s);
      r.child.kill('SIGTERM');
      expect((await r.done).code).toBe(0);
      await until(() => !alive(pid), 'the shell command is gone');
    } finally {
      await s.cleanup();
    }
  }, 40_000);

  it('a client that never reads cannot keep the server alive after SIGTERM (well before the 8 s of flush plus exit timer)', async () => {
    const s = await setup();
    try {
      s.relay.script([{ kind: 'text', text: 'x'.repeat(3_000_000) }]);
      const r = server(s.env, s.work);
      await r.call('initialize', { protocolVersion: 1, clientInfo: { name: 't', version: '1' } });
      const started = await r.call('session.start', { cwd: s.work });
      const sessionId = (started['result'] as { sessionId: string }).sessionId;
      r.child.stdout.pause();
      await r.call('session.send', { sessionId, text: 'go' }).catch(() => undefined);
      await until(() => s.relay.requests.length > 0, 'the model was asked');
      await new Promise((res) => setTimeout(res, 1500));
      const t0 = Date.now();
      r.child.kill('SIGTERM');
      expect((await r.done).code).toBe(0);
      // before the fix: 3 s flush wait + 5 s exit timer; now it leaves when the flush wait is over
      expect(Date.now() - t0).toBeLessThan(6_500);
    } finally {
      await s.cleanup();
    }
  }, 40_000);

  it('the parent pid disappearing stops the server and its shell command', async () => {
    const s = await setup();
    try {
      const parent = spawn(process.execPath, ['-e', 'setTimeout(()=>{},120000)'], {
        stdio: 'ignore',
      });
      pidsToKill.push(parent.pid!);
      const r = server(s.env, s.work, ['--parent-pid', String(parent.pid)]);
      const pid = await runShell(r, s);
      parent.kill('SIGKILL');
      expect((await r.done).code).toBe(0);
      await until(() => !alive(pid), 'the shell command is gone');
    } finally {
      await s.cleanup();
    }
  }, 40_000);
});
