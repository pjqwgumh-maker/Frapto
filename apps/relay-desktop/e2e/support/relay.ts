// SPDX-License-Identifier: Apache-2.0
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { makeTempDir } from './tempdirs';

/** Origin the UI is served from (vite preview, playwright.config.ts). */
export const UI_ORIGIN = 'http://127.0.0.1:4173';

export interface RunningRelay {
  baseUrl: string;
  /** Current token (changes at every start and on rotate). */
  token: string;
  home: string;
  port: number;
  stdout(): string;
  stderr(): string;
  /** Kills the process (SIGKILL), leaving relay.json behind like a crash would. */
  kill(): Promise<void>;
  /** Starts it again on the same port with the same home (a new token). */
  restart(): Promise<void>;
  /** `frapto-relay token rotate` against this home (SIGHUP); updates `token`. */
  rotateToken(): Promise<void>;
  /** Replaces config.toml as an editor would (write + rename). */
  editConfigFile(text: string): Promise<void>;
  configPath: string;
  discoveryPath: string;
  /** Stops it if running and removes the temp directory. */
  dispose(): Promise<void>;
}

const live = new Set<RunningRelay>();
const children = new Set<ChildProcess>();
// A worker that dies in the middle of a test must not leave a relay behind.
process.on('exit', () => {
  for (const c of children) {
    try {
      c.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

function binary(): string {
  const bin = process.env['FRAPTO_E2E_RELAY_BIN'];
  if (!bin) throw new Error('FRAPTO_E2E_RELAY_BIN is not set (globalSetup builds the relay)');
  return bin;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

/** The smallest valid configuration plus whatever tables the test adds. */
export function baseConfig(port: number, extra = ''): string {
  return `version = 1

[server]
listen = "127.0.0.1:${port}"
allowed_origins = ["${UI_ORIGIN}"]

${extra}`;
}

interface Discovery {
  base_url: string;
  token: string;
}

function readDiscovery(path: string): Discovery | undefined {
  try {
    const d = JSON.parse(readFileSync(path, 'utf8')) as Partial<Discovery>;
    if (typeof d.base_url === 'string' && typeof d.token === 'string' && d.token !== '') {
      return { base_url: d.base_url, token: d.token };
    }
  } catch {
    /* not there yet */
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, ms: number, f: () => T | undefined | Promise<T | undefined>) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/**
 * Starts the real relay binary under a fresh FRAPTO_HOME (file secrets
 * backend, no keychain, no network except the loopback listener). `config`
 * is the full config.toml text; build it with `baseConfig(port, ...)`. When a
 * test needs the port inside its config, call `freePort()` first and pass it.
 */
export async function startRelay(opts: {
  config: string | ((port: number) => string);
  env?: Record<string, string>;
  port?: number;
}): Promise<RunningRelay> {
  const port = opts.port ?? (await freePort());
  const root = makeTempDir('frapto-e2e-');
  const home = join(root, 'home');
  mkdirSync(join(home, 'config'), { recursive: true, mode: 0o700 });
  const configPath = join(home, 'config', 'config.toml');
  writeFileSync(configPath, typeof opts.config === 'function' ? opts.config(port) : opts.config, {
    mode: 0o600,
  });
  const discoveryPath = join(home, 'run', 'relay.json');
  // An allow-list, not the whole environment: no provider keys or FRAPTO_* settings of the
  // machine running the tests can reach the relay.
  const inherited: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'LANG', 'LC_ALL']) {
    if (process.env[k] !== undefined) inherited[k] = process.env[k];
  }
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    FRAPTO_HOME: home,
    FRAPTO_SECRETS_BACKEND: 'file',
    HOME: root,
    ...opts.env,
  };

  let proc: ChildProcess | undefined;
  let exited: Promise<void> = Promise.resolve();
  let out = '';
  let err = '';

  const r: RunningRelay = {
    baseUrl: '',
    token: '',
    home,
    port,
    configPath,
    discoveryPath,
    stdout: () => out,
    stderr: () => err,
    async kill() {
      const p = proc;
      if (!p) return;
      p.kill('SIGKILL');
      await exited;
      proc = undefined;
    },
    async restart() {
      await r.kill();
      await launch();
    },
    async rotateToken() {
      await new Promise<void>((resolve, reject) => {
        execFile(binary(), ['token', 'rotate'], { env }, (e, so, se) =>
          e
            ? reject(new Error(`token rotate failed: ${se || so}`.replace(/tok[^\s]+/g, '[x]')))
            : resolve(),
        );
      });
      const prev = r.token;
      const d = await until('rotated relay.json', 5000, () => {
        const x = readDiscovery(discoveryPath);
        return x && x.token !== prev ? x : undefined;
      });
      r.token = d.token;
    },
    async editConfigFile(text) {
      const tmp = `${configPath}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      const { renameSync } = await import('node:fs');
      renameSync(tmp, configPath);
    },
    async dispose() {
      live.delete(r);
      await r.kill();
      rmSync(root, { recursive: true, force: true });
    },
  };

  async function launch() {
    // A killed relay leaves relay.json behind; the new one must replace it.
    const stale = readDiscovery(discoveryPath)?.token;
    const p = spawn(binary(), ['serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    proc = p;
    children.add(p);
    p.stdout?.on('data', (b: Buffer) => (out += b.toString()));
    p.stderr?.on('data', (b: Buffer) => (err += b.toString()));
    exited = new Promise<void>((resolve) => {
      p.once('exit', () => {
        children.delete(p);
        resolve();
      });
    });
    const d = await until('relay.json', 10_000, () => {
      if (p.exitCode !== null) throw new Error(`relay exited early (${p.exitCode}): ${err}`);
      const x = readDiscovery(discoveryPath);
      return x && x.token !== stale ? x : undefined;
    });
    r.baseUrl = d.base_url.replace(/\/$/, '');
    r.token = d.token;
    await until('health', 10_000, async () => {
      try {
        const res = await fetch(`${r.baseUrl}/admin/v1/health`);
        return res.ok ? true : undefined;
      } catch {
        return undefined;
      }
    });
  }

  live.add(r);
  try {
    await launch();
  } catch (e) {
    await r.dispose();
    throw e;
  }
  return r;
}

/** For the suite's own leak check. */
export function liveRelays(): number {
  return live.size;
}
