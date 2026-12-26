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
