// SPDX-License-Identifier: Apache-2.0
//
// Starts the real `frapto-relay` binary under a throw-away FRAPTO_HOME. The
// shape (allow-listed environment, file secrets backend, waiting for
// relay.json and /admin/v1/health, kill / restart / rotateToken, cleanup that
// also runs when the test process dies) follows
// apps/relay-desktop/e2e/support/relay.ts and globalSetup.ts, copied rather
// than imported because that harness is not changed by this plan.

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import {
  RELAY_PID_FILE,
  makeTempDir,
  onProcessEnd,
  removeTempDir,
  type RelayPidRecord,
} from './tempdirs';

export interface RunningRelay {
  baseUrl: string;
  /** Current token (changes at every start and on rotate). */
  token: string;
  home: string;
  port: number;
  configPath: string;
  discoveryPath: string;
  stdout(): string;
  stderr(): string;
  /** Kills the process (SIGKILL), leaving relay.json behind like a crash would. */
  kill(): Promise<void>;
  /** Starts it again on the same port with the same home (a new token). */
  restart(): Promise<void>;
  /** `frapto-relay token rotate` against this home (SIGHUP); updates `token`. */
  rotateToken(): Promise<void>;
  /** Stops it if running and removes the temp directory. */
  dispose(): Promise<void>;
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

/** Never let a token (the machine's or the relay's) into a message that reaches a test report. */
const scrub = (s: string, ...known: string[]): string => {
  let out = s.replace(/frl_[0-9A-Za-z]+/g, '[redacted]');
  for (const k of known) if (k) out = out.split(k).join('[redacted]');
  return out;
};

let built: Promise<string> | undefined;

/**
 * Builds the relay once per process (the same `go build` as relay/test/e2e)
 * and returns the binary's path. `FRAPTO_E2E_RELAY_BIN`, when set, is returned
 * as it is and nothing is built. The build directory is removed when the
 * process ends. The environment is not modified: a global setup that wants its
 * workers to share the build sets `FRAPTO_E2E_RELAY_BIN` itself.
 */
export function buildRelay(): Promise<string> {
  const prebuilt = process.env['FRAPTO_E2E_RELAY_BIN'];
  if (prebuilt) return Promise.resolve(prebuilt);
  built ??= (async () => {
    const dir = makeTempDir('frapto-testkit-bin-');
    const out = join(dir, process.platform === 'win32' ? 'frapto-relay.exe' : 'frapto-relay');
    const relayDir = resolve(import.meta.dirname, '..', '..', '..', 'relay');
    try {
      await new Promise<void>((resolveBuild, reject) => {
        execFile(
          'go',
          ['build', '-o', out, './cmd/frapto-relay'],
          { cwd: relayDir, maxBuffer: 8 * 1024 * 1024 },
          (e, so, se) =>
            e ? reject(new Error(`go build failed: ${se || so || e.message}`)) : resolveBuild(),
        );
      });
    } catch (e) {
      removeTempDir(dir); // a failed build leaves nothing behind
      built = undefined;
      throw e;
    }
    return out;
  })();
  return built;
}

/** A free loopback port. There is a window before the caller binds it, so the launcher does not use it: it lets the relay pick (`listen = "127.0.0.1:0"`). */
export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolvePort(port));
    });
  });
}

/**
 * config.toml text: `version = 1`, the listener, one `openai-compat` provider
 * "up" (no keys) pointing at `upstreamBaseUrl`, the route "main" (up/m) and
 * `[defaults] chat = "main"`. `startRealRelay` passes port 0 (the relay picks
 * a free port itself, which removes the pick-then-bind race).
 */
export function upstreamRelayConfig(port: number, upstreamBaseUrl: string): string {
  return `version = 1

[server]
listen = "127.0.0.1:${port}"

[[providers]]
id = "up"
type = "openai-compat"
base_url = ${JSON.stringify(upstreamBaseUrl)}
keys = []

[[routes]]
name = "main"
targets = [{ model = "up/m" }]

[defaults]
chat = "main"
`;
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

/**
 * Starts the real relay under a fresh FRAPTO_HOME (file secrets backend, no
 * keychain, nothing of this machine's environment). `config` is the whole
 * config.toml text, or a function of the listener's port (see
 * `upstreamRelayConfig`): 0 at the first start, so the relay chooses a free
 * port; after that the file is rewritten with the real port for `restart()`,
 * which keeps it. A text config is used as it is. `env` is added to the relay's environment (for
 * example a provider key `keys = ["env:NAME"]` refers to).
 */
export async function startRealRelay(o: {
  config: string | ((port: number) => string);
  env?: Record<string, string>;
}): Promise<RunningRelay> {
  const bin = await buildRelay();
  const root = makeTempDir('frapto-testkit-relay-');
  const home = join(root, 'home');
  const configPath = join(home, 'config', 'config.toml');
  const configText = (port: number) => (typeof o.config === 'function' ? o.config(port) : o.config);
  try {
    mkdirSync(join(home, 'config'), { recursive: true, mode: 0o700 });
    writeFileSync(configPath, configText(0), { mode: 0o600 });
  } catch (e) {
    removeTempDir(root); // nothing may stay behind when the setup itself fails
    throw e;
  }
  const discoveryPath = join(home, 'run', 'relay.json');
  // An allow-list, not the whole environment: no provider keys or FRAPTO_*
  // settings of the machine running the tests can reach the relay.
  const inherited: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'LANG', 'LC_ALL']) {
    if (process.env[k] !== undefined) inherited[k] = process.env[k];
  }
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    FRAPTO_HOME: home,
    FRAPTO_SECRETS_BACKEND: 'file',
    HOME: root,
    ...o.env,
  };

  let proc: ChildProcess | undefined;
  let exited: Promise<void> = Promise.resolve();
  let out = '';
  let err = '';
  let disposed = false;
  // A test process that dies must not leave the relay behind.
  const unregister = onProcessEnd(() => {
    try {
      proc?.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  });

  const r: RunningRelay = {
    baseUrl: '',
    token: '',
    home,
    port: 0,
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
      // Same port as before: a function config is written again with the real one.
      if (typeof o.config === 'function') {
        writeFileSync(configPath, configText(r.port), { mode: 0o600 });
      }
      await launch();
    },
    async rotateToken() {
      const prev = r.token;
      await new Promise<void>((resolveRotate, reject) => {
        execFile(bin, ['token', 'rotate'], { env }, (e, so, se) =>
          e
            ? reject(
                new Error(`token rotate failed: ${scrub(String(se || so || e.message), prev)}`),
              )
            : resolveRotate(),
        );
      });
      const d = await until('rotated relay.json', 5000, () => {
        const x = readDiscovery(discoveryPath);
        return x && x.token !== prev ? x : undefined;
      });
      r.token = d.token;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      unregister();
      await r.kill();
      removeTempDir(root);
    },
  };

  async function launch() {
    // A killed relay leaves relay.json behind; the new one must replace it.
    const stale = readDiscovery(discoveryPath)?.token;
    const p = spawn(bin, ['serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    proc = p;
    let spawnError: Error | undefined;
    p.once('error', (e) => (spawnError = e)); // ENOENT / EACCES: no 'exit' code to look at
    // For the reaper: what identifies this relay, written before anything can go wrong.
    if (p.pid !== undefined) {
      const rec: RelayPidRecord = { pid: p.pid, bin };
      // Where /proc cannot tell the reaper whose process this is, the start time does.
      if (process.platform !== 'win32' && !existsSync('/proc/self/environ')) {
        try {
          rec.start = execFileSync('ps', ['-p', String(p.pid), '-o', 'lstart='], {
            encoding: 'utf8',
          }).trim();
        } catch {
          /* unverifiable: the reaper will not kill it */
        }
      }
      writeFileSync(join(root, RELAY_PID_FILE), JSON.stringify(rec));
    }
    p.stdout?.on('data', (b: Buffer) => (out += b.toString()));
    p.stderr?.on('data', (b: Buffer) => (err += b.toString()));
    exited = new Promise<void>((resolveExit) => {
      p.once('exit', () => resolveExit());
      p.once('error', () => resolveExit());
    });
    const d = await until('relay.json', 10_000, () => {
      if (spawnError) throw new Error(`could not start the relay: ${scrub(spawnError.message)}`);
      if (p.exitCode !== null || p.signalCode !== null) {
        throw new Error(
          `relay exited early (${p.exitCode ?? p.signalCode}): ${scrub((err || out).trim())}`,
        );
      }
      const x = readDiscovery(discoveryPath);
      return x && x.token !== stale ? x : undefined;
    });
    r.baseUrl = d.base_url.replace(/\/$/, '');
    r.token = d.token;
    r.port = Number(new URL(r.baseUrl).port);
    await until('health', 10_000, async () => {
      try {
        const res = await fetch(`${r.baseUrl}/admin/v1/health`);
        await res.arrayBuffer();
        return res.ok ? true : undefined;
      } catch {
        return undefined;
      }
    });
  }

  try {
    await launch();
  } catch (e) {
    await r.dispose();
    throw e;
  }
  return r;
}
