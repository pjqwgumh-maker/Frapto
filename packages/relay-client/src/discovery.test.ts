// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chownSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { startFakeRelay, type FakeRelay } from '@frapto/relay-testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Secret } from '@frapto/api-client';
import { defaultPidAlive, discoverRelay, type RelayConnection } from './discovery';
import { RelayUnavailableError } from './errors';

const SENTINEL = 'frl_SENTINELtokenValue0123456789abcdefghijklmnopqrstuv';
const POSIX = process.platform !== 'win32';
const IS_ROOT = POSIX && process.getuid?.() === 0;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmpHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'frapto-disc-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

interface FileInfo {
  version?: unknown;
  pid?: unknown;
  base_url?: unknown;
  token?: unknown;
  relay_version?: unknown;
  mode?: unknown;
  started_at?: unknown;
  [extra: string]: unknown;
}
const goodInfo = (o: FileInfo = {}): FileInfo => ({
  version: 1,
  pid: process.pid,
  base_url: 'http://127.0.0.1:4141',
  token: SENTINEL,
  relay_version: '1.2.3',
  mode: 'daemon',
  started_at: '2026-12-25T00:00:00Z',
  ...o,
});
/** Writes `<home>/run/relay.json` (the FRAPTO_HOME layout) and returns its path. */
function writeRelayJson(home: string, content: FileInfo | string | Buffer, mode = 0o600): string {
  const dir = join(home, 'run');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'relay.json');
  writeFileSync(
    path,
    typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content) : content,
    { mode },
  );
  if (POSIX) chmodSync(path, mode);
  return path;
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}
const HEALTH = () => Response.json({ status: 'ok', version: '1.2.3' });
function recordingFetch(answer: (url: string) => Response | Promise<Response> = HEALTH) {
  const calls: Call[] = [];
  const fn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return answer(url);
  };
  return { fn, calls };
}

async function failure(p: Promise<unknown>): Promise<RelayUnavailableError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(RelayUnavailableError);
    return e as RelayUnavailableError;
  }
  throw new Error('expected discoverRelay to reject');
}

const base = (home: string, extra: Partial<Parameters<typeof discoverRelay>[0]> = {}) => ({
  env: { FRAPTO_HOME: home } as Record<string, string | undefined>,
  platform: process.platform,
  home: '/nonexistent-home',
  ...extra,
});

describe('discoverRelay: environment', () => {
  it('env url+token wins over the file', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ token: 'frl_fromTheFileNotTheEnv0000000000000000000000000' }));
    const { fn, calls } = recordingFetch();
    const c = await discoverRelay({
      ...base(home),
      env: {
        FRAPTO_HOME: home,
        FRAPTO_RELAY_URL: 'http://127.0.0.1:5555/',
        FRAPTO_RELAY_TOKEN: SENTINEL,
      },
      fetch: fn,
    });
    expect(c.source).toBe('env');
    expect(c.baseUrl).toBe('http://127.0.0.1:5555');
    expect(c.token).toBeInstanceOf(Secret);
    expect(c.token.reveal()).toBe(SENTINEL);
    expect(c.warnings).toEqual([]);
    expect(calls.map((x) => x.url)).toEqual(['http://127.0.0.1:5555/admin/v1/health']);
  });

  it('half-set env is bad_env and names the missing variable', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const { fn, calls } = recordingFetch();
    const noToken = await failure(
      discoverRelay({
        ...base(home),
        env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: 'http://127.0.0.1:1' },
        fetch: fn,
      }),
    );
    expect(noToken.reason).toBe('bad_env');
    expect(noToken.message).toContain('FRAPTO_RELAY_TOKEN');
    const noUrl = await failure(
      discoverRelay({
        ...base(home),
        env: { FRAPTO_HOME: home, FRAPTO_RELAY_TOKEN: SENTINEL },
        fetch: fn,
      }),
    );
    expect(noUrl.reason).toBe('bad_env');
    expect(noUrl.message).toContain('FRAPTO_RELAY_URL');
    expect(noUrl.message).not.toContain(SENTINEL);
    // an empty variable is unset (Go: os.Getenv)
    const emptyTok = await failure(
      discoverRelay({
        ...base(home),
        env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: 'http://127.0.0.1:1', FRAPTO_RELAY_TOKEN: '' },
        fetch: fn,
      }),
    );
    expect(emptyTok.reason).toBe('bad_env');
    expect(calls).toEqual([]);
  });

  it('empty env variables fall through to the file', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const { fn } = recordingFetch();
    const c = await discoverRelay({
      ...base(home),
      env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: '', FRAPTO_RELAY_TOKEN: '' },
      fetch: fn,
    });
    expect(c.source).toBe('file');
  });

  it('https remote via env is allowed, http remote via env is refused unless FRAPTO_ALLOW_INSECURE_REMOTE=1', async () => {
    const home = tmpHome();
    const env = (url: string, extra: Record<string, string> = {}) => ({
      FRAPTO_HOME: home,
      FRAPTO_RELAY_URL: url,
      FRAPTO_RELAY_TOKEN: SENTINEL,
      ...extra,
    });
    const ok = recordingFetch();
    const c = await discoverRelay({
      ...base(home),
      env: env('https://relay.example.com/'),
      fetch: ok.fn,
    });
    expect(c.baseUrl).toBe('https://relay.example.com');
    expect(ok.calls[0]?.url).toBe('https://relay.example.com/admin/v1/health');

    const refused = recordingFetch();
    const e = await failure(
      discoverRelay({
        ...base(home),
        env: env('http://relay.example.com:4141'),
        fetch: refused.fn,
      }),
    );
    expect(e.reason).toBe('insecure_url');
    expect(e.message).toContain('FRAPTO_ALLOW_INSECURE_REMOTE=1');
    expect(refused.calls).toEqual([]);
    for (const v of ['true', 'yes', '0', '', '1 ', 'on']) {
      const r = await failure(
        discoverRelay({
          ...base(home),
          env: env('http://relay.example.com', { FRAPTO_ALLOW_INSECURE_REMOTE: v }),
          fetch: refused.fn,
        }),
      );
      expect(r.reason).toBe('insecure_url');
    }
    expect(refused.calls).toEqual([]);

    const allowed = recordingFetch();
    const a = await discoverRelay({
      ...base(home),
      env: env('http://relay.example.com:4141', { FRAPTO_ALLOW_INSECURE_REMOTE: '1' }),
      fetch: allowed.fn,
    });
    expect(a.baseUrl).toBe('http://relay.example.com:4141');
    expect(allowed.calls).toHaveLength(1);
  });

  it('http loopback via env is allowed in every spelling the file allows', async () => {
    const home = tmpHome();
    for (const url of ['http://127.0.0.1:4141', 'http://localhost:4141', 'http://[::1]:4141']) {
      const { fn } = recordingFetch();
      const c = await discoverRelay({
        ...base(home),
        env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: url, FRAPTO_RELAY_TOKEN: SENTINEL },
        fetch: fn,
      });
      expect(c.baseUrl).toBe(url);
    }
  });

  it('refuses URLs that could send the token somewhere unexpected, without sending anything', async () => {
    const home = tmpHome();
    const bad: [string, RelayUnavailableError['reason']][] = [
      ['ftp://relay.example.com', 'insecure_url'],
      ['file:///etc/passwd', 'insecure_url'],
      ['javascript:alert(1)', 'bad_env'],
      ['https://user:hunter2@relay.example.com', 'insecure_url'],
      ['https://relay.example.com/?token=x', 'insecure_url'],
      ['https://relay.example.com/#frag', 'insecure_url'],
      ['not a url', 'bad_env'],
      ['relay.example.com:4141', 'bad_env'],
      ['  ', 'bad_env'],
    ];
    const { fn, calls } = recordingFetch();
    for (const [url, reason] of bad) {
      const e = await failure(
        discoverRelay({
          ...base(home),
          env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: url, FRAPTO_RELAY_TOKEN: SENTINEL },
          fetch: fn,
        }),
      );
      expect(e.reason, url).toBe(reason);
      expect(e.message, url).not.toContain('hunter2');
      expect(e.message, url).not.toContain(SENTINEL);
    }
    expect(calls).toEqual([]);
  });

  it('refuses a token that cannot be a bearer credential (and never quotes it)', async () => {
    const home = tmpHome();
    const { fn, calls } = recordingFetch();
    for (const t of [
      `${SENTINEL}\nX-Evil: 1`,
      `${SENTINEL} two`,
      `${SENTINEL}\u00e9`,
      'a'.repeat(5000),
    ]) {
      const e = await failure(
        discoverRelay({
          ...base(home),
          env: { FRAPTO_HOME: home, FRAPTO_RELAY_URL: 'http://127.0.0.1:1', FRAPTO_RELAY_TOKEN: t },
          fetch: fn,
        }),
      );
      expect(e.reason).toBe('bad_env');
      expect(e.message).toContain('FRAPTO_RELAY_TOKEN');
      expect(e.message).not.toContain(SENTINEL);
    }
    expect(calls).toEqual([]);
  });

  it('a relative FRAPTO_HOME is refused (a relay.json in the working directory is not trusted)', async () => {
    const { fn, calls } = recordingFetch();
    const e = await failure(
      discoverRelay({
        env: { FRAPTO_HOME: 'relative/dir' },
        platform: 'linux',
        home: '/h',
        fetch: fn,
      }),
    );
    expect(e.reason).toBe('bad_env');
    expect(e.message).toContain('FRAPTO_HOME');
    const noHome = await failure(
      discoverRelay({ env: {}, platform: 'linux', home: '', fetch: fn }),
    );
    expect(noHome.reason).toBe('bad_env');
    expect(calls).toEqual([]);
  });
});

describe('discoverRelay: relay.json', () => {
  it('reads relay.json and checks health', async () => {
    const relay: FakeRelay = await startFakeRelay({ token: SENTINEL });
    cleanups.push(() => relay.stop());
    const home = tmpHome();
    relay.writeDiscovery(home);
    const c = await discoverRelay(base(home));
    expect(c.source).toBe('file');
    expect(c.baseUrl).toBe(relay.baseUrl);
    expect(c.token.reveal()).toBe(SENTINEL);
    expect(c.mode).toBe('daemon');
    expect(c.relayVersion).toBe('0.0.0-fake');
    expect(c.pid).toBe(process.pid);
    expect(c.warnings).toEqual([]);
    const health = relay.requests.filter((r) => r.path === '/admin/v1/health');
    expect(health).toHaveLength(1);
    // the token is not sent to a relay whose identity is not yet established
    expect(health[0]?.headers['authorization']).toBeUndefined();
  });

  it('uses the XDG layout when FRAPTO_HOME is unset', async () => {
    const root = tmpHome();
    const run = join(root, 'xdg-run', 'frapto');
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, 'relay.json'), JSON.stringify(goodInfo()), { mode: 0o600 });
    const { fn } = recordingFetch();
    const c = await discoverRelay({
      env: { XDG_RUNTIME_DIR: join(root, 'xdg-run') },
      platform: 'linux',
      home: join(root, 'nohome'),
      fetch: fn,
    });
    expect(c.source).toBe('file');
  });

  it('no relay.json (or no run directory) is not_running, and says how to start it', async () => {
    const home = tmpHome();
    const { fn, calls } = recordingFetch();
    const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
    expect(e.reason).toBe('not_running');
    expect(e.message).toContain('frapto-relay serve');
    expect(e.message).toContain('FRAPTO_RELAY_URL');
    expect(calls).toEqual([]);
    mkdirSync(join(home, 'run'));
    expect((await failure(discoverRelay({ ...base(home), fetch: fn }))).reason).toBe('not_running');
  });

  it('stale pid is not_running and no request is made', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ pid: 424242 }));
    const { fn, calls } = recordingFetch();
    const seen: number[] = [];
    const e = await failure(
      discoverRelay({ ...base(home), fetch: fn, pidAlive: (p) => (seen.push(p), false) }),
    );
    expect(e.reason).toBe('not_running');
    expect(e.message).toContain('frapto-relay serve');
    expect(seen).toEqual([424242]);
    expect(calls).toEqual([]);
  });

  it('the default pid check sees a dead process and a live one', async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const dead = child.pid ?? 0;
    await new Promise((r) => child.once('exit', r));
    expect(defaultPidAlive(dead)).toBe(false);
    expect(defaultPidAlive(process.pid)).toBe(true);
    expect(defaultPidAlive(0)).toBe(false);
    expect(defaultPidAlive(-1)).toBe(false);
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ pid: dead }));
    const { fn } = recordingFetch();
    expect((await failure(discoverRelay({ ...base(home), fetch: fn }))).reason).toBe('not_running');
  });

  it("EPERM from kill(pid, 0) means alive (someone else's process)", () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    expect(defaultPidAlive(4242)).toBe(true);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(defaultPidAlive(4242)).toBe(false);
  });

  it('unhealthy answer is unhealthy; an unreachable port is not_running', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const e503 = await failure(
      discoverRelay({
        ...base(home),
        fetch: recordingFetch(() => new Response('x', { status: 503 })).fn,
      }),
    );
    expect(e503.reason).toBe('unhealthy');
    expect(e503.message).toContain('frapto-relay');
    const e204 = await failure(
      discoverRelay({
        ...base(home),
        fetch: recordingFetch(() => new Response(null, { status: 204 })).fn,
      }),
    );
    expect(e204.reason).toBe('unhealthy');
    const refused = await failure(
      discoverRelay({
        ...base(home),
        fetch: async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        },
      }),
    );
    expect(refused.reason).toBe('not_running');
  });

  it('a relay that does not answer within the timeout is unhealthy', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const hang: typeof fetch = (_u, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason ?? new Error('aborted')),
        );
      });
    const t0 = Date.now();
    const e = await failure(discoverRelay({ ...base(home), fetch: hang, timeoutMs: 50 }));
    expect(e.reason).toBe('unhealthy');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('health is requested with redirect: error and without credentials', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const { fn, calls } = recordingFetch();
    await discoverRelay({ ...base(home), fetch: fn });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(calls[0]?.init?.method ?? 'GET').toBe('GET');
    expect(JSON.stringify(calls[0]?.init?.headers ?? {})).not.toContain(SENTINEL);
  });

  it('a redirect answer is not followed', async () => {
    let hits = 0;
    const target = createServer((_q, s) => {
      hits++;
      s.end('ok');
    });
    const redirector = createServer((_q, s) => {
      const a = target.address();
      s.writeHead(302, {
        location: `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/admin/v1/health`,
      });
      s.end();
    });
    const listen = (s: Server) =>
      new Promise<number>((r) =>
        s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)),
      );
    await listen(target);
    const port = await listen(redirector);
    cleanups.push(
      () => new Promise<void>((r) => target.close(() => r())),
      () => new Promise<void>((r) => redirector.close(() => r())),
    );
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ base_url: `http://127.0.0.1:${port}` }));
    const e = await failure(discoverRelay(base(home)));
    expect(e.reason).toBe('unhealthy');
    expect(hits).toBe(0);
  });

  it('version 2 is unsupported_version', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ version: 2 }));
    const { fn, calls } = recordingFetch();
    const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
    expect(e.reason).toBe('unsupported_version');
    expect(e.message).toContain('2');
    expect(e.message).toMatch(/update|upgrade/i);
    expect(calls).toEqual([]);
  });

  it('a non-numeric version is bad_file and is not echoed', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ version: SENTINEL }));
    const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect(e.reason).toBe('bad_file');
    expect(e.message).not.toContain(SENTINEL);
  });

  it('non-loopback base_url in the file is insecure_url and no request is sent', async () => {
    const bad = [
      'http://example.com:4141',
      'http://192.168.1.5:4141',
      'http://0.0.0.0:4141',
      'http://127.0.0.1.evil.example:4141',
      'http://localhost:4141', // the relay writes numeric hosts only; a name depends on the resolver
      'http://localhost.evil.example:4141',
      'http://127.0.0.1', // the relay always writes a port
      'http://[::1]',
      'http://localhost@evil.example:4141',
      'http://127.0.0.1:4141@evil.example',
      'http://user:pass@127.0.0.1:4141',
      'http://127.0.0.1:4141/prefix',
      'http://127.0.0.1:4141/?x=1',
      'http://127.0.0.1:4141/#f',
      'https://127.0.0.1:4141',
      'https://example.com',
      'ftp://127.0.0.1',
      'file:///tmp/x',
      'http://[::2]:4141',
      'http://127.0.0.1:0',
      'http://127.0.0.1:99999',
      'http://127.0.0.1:4141\\@evil.example',
      'http://127.0.0.1:4141 ',
    ];
    for (const base_url of bad) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo({ base_url }));
      const { fn, calls } = recordingFetch();
      const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
      expect(['insecure_url', 'bad_file'], base_url).toContain(e.reason);
      expect(e.message, base_url).not.toContain(SENTINEL);
      expect(e.message, base_url).not.toContain('evil.example');
      expect(calls, base_url).toEqual([]);
    }
    // the cases that are well-formed URLs to somewhere else are insecure_url specifically
    for (const base_url of [
      'http://example.com:4141',
      'https://127.0.0.1:4141',
      'http://user:pass@127.0.0.1:4141',
    ]) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo({ base_url }));
      const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
      expect(e.reason, base_url).toBe('insecure_url');
    }
  });

  it('the loopback spellings the relay writes are accepted', async () => {
    for (const base_url of [
      'http://127.0.0.1:4141',
      'http://[::1]:4143',
      'http://127.0.0.1:4144/',
    ]) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo({ base_url }));
      const { fn, calls } = recordingFetch();
      const c = await discoverRelay({ ...base(home), fetch: fn });
      expect(c.baseUrl).toBe(base_url.replace(/\/$/, ''));
      expect(calls[0]?.url).toBe(`${c.baseUrl}/admin/v1/health`);
    }
  });

  it('a file whose base_url was rewritten after a good read is checked again on the next discovery', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const { fn, calls } = recordingFetch();
    await discoverRelay({ ...base(home), fetch: fn });
    writeRelayJson(home, goodInfo({ base_url: 'http://attacker.example:4141' }));
    const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
    expect(e.reason).toBe('insecure_url');
    expect(calls).toHaveLength(1);
  });

  it.skipIf(!POSIX)('a file owned by another uid is refused', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const { fn, calls } = recordingFetch();
    vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
    expect(e.reason).toBe('bad_file');
    expect(e.message).toMatch(/owned|owner/i);
    expect(e.message).not.toContain(SENTINEL);
    expect(calls).toEqual([]);
  });

  it.skipIf(!IS_ROOT)('a file really chowned to another user is refused', async () => {
    const home = tmpHome();
    const path = writeRelayJson(home, goodInfo());
    chownSync(path, 12345, 12345);
    const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect(e.reason).toBe('bad_file');
    expect(e.message).toMatch(/owned|owner/i);
  });

  it.skipIf(!POSIX)('a relay.json writable by group or others is refused', async () => {
    for (const mode of [0o660, 0o664, 0o666, 0o602, 0o620, 0o622, 0o770]) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo(), mode);
      const { fn, calls } = recordingFetch();
      const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
      expect(e.reason, mode.toString(8)).toBe('bad_file');
      expect(e.message, mode.toString(8)).toMatch(/writable/i);
      expect(e.message).toContain('frapto-relay serve');
      expect(e.message).not.toContain(SENTINEL);
      expect(calls).toEqual([]);
    }
  });

  it.skipIf(!POSIX)('a relay.json readable by others warns but connects', async () => {
    for (const mode of [0o644, 0o640, 0o604, 0o444]) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo(), mode);
      const { fn } = recordingFetch();
      const c = await discoverRelay({ ...base(home), fetch: fn });
      expect(c.token.reveal()).toBe(SENTINEL);
      expect(c.warnings).toHaveLength(1);
      expect(c.warnings[0]).toMatch(/chmod 600/);
      expect(c.warnings[0]).toMatch(/readable by other users/);
      expect(c.warnings[0]).not.toContain(SENTINEL);
      expect(c.warnings[0]).not.toContain(home);
    }
    const strict = tmpHome();
    writeRelayJson(strict, goodInfo(), 0o400);
    expect((await discoverRelay({ ...base(strict), fetch: recordingFetch().fn })).warnings).toEqual(
      [],
    );
  });

  it.skipIf(!POSIX)('a symlinked relay.json is not followed', async () => {
    const home = tmpHome();
    const elsewhere = join(tmpHome(), 'real.json');
    writeFileSync(elsewhere, JSON.stringify(goodInfo()), { mode: 0o600 });
    mkdirSync(join(home, 'run'), { recursive: true });
    symlinkSync(elsewhere, join(home, 'run', 'relay.json'));
    const { fn, calls } = recordingFetch();
    const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
    expect(e.reason).toBe('bad_file');
    expect(e.message).toMatch(/symlink|regular file/i);
    expect(calls).toEqual([]);
  });

  it.skipIf(!POSIX)(
    'a directory or a FIFO in place of relay.json is bad_file and does not hang',
    async () => {
      const home = tmpHome();
      mkdirSync(join(home, 'run', 'relay.json'), { recursive: true });
      expect(
        (await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }))).reason,
      ).toBe('bad_file');
      const home2 = tmpHome();
      mkdirSync(join(home2, 'run'), { recursive: true });
      const { execFileSync } = await import('node:child_process');
      execFileSync('mkfifo', [join(home2, 'run', 'relay.json')]);
      expect(
        (await failure(discoverRelay({ ...base(home2), fetch: recordingFetch().fn }))).reason,
      ).toBe('bad_file');
    },
  );

  it('malformed or oversized file is bad_file without echoing its content', async () => {
    const cases: [string, string | Buffer][] = [
      ['not json', `this is not json ${SENTINEL}`],
      ['truncated json', `{"version":1,"token":"${SENTINEL}`],
      ['empty', ''],
      ['array', `["${SENTINEL}"]`],
      ['null', 'null'],
      ['string', `"${SENTINEL}"`],
      ['oversized', JSON.stringify(goodInfo({ relay_version: 'x'.repeat(70 * 1024) }))],
      ['oversized garbage', `${SENTINEL}${'x'.repeat(70 * 1024)}`],
      [
        'invalid utf-8',
        Buffer.concat([
          Buffer.from(`{"version":1,"token":"${SENTINEL}`),
          Buffer.from([0xff, 0xfe]),
          Buffer.from('"}'),
        ]),
      ],
      ['missing token', JSON.stringify({ ...goodInfo(), token: undefined })],
      ['empty token', JSON.stringify(goodInfo({ token: '' }))],
      ['numeric token', JSON.stringify(goodInfo({ token: 12345 }))],
      ['token with a newline', JSON.stringify(goodInfo({ token: `${SENTINEL}\nX-Evil: 1` }))],
      ['token with a space', JSON.stringify(goodInfo({ token: `${SENTINEL} two` }))],
      ['missing base_url', JSON.stringify({ ...goodInfo(), base_url: undefined })],
      ['non-string base_url', JSON.stringify(goodInfo({ base_url: 7 }))],
      ['unparseable base_url', JSON.stringify(goodInfo({ base_url: 'not a url' }))],
      ['missing pid', JSON.stringify({ ...goodInfo(), pid: undefined })],
      ['string pid', JSON.stringify(goodInfo({ pid: SENTINEL }))],
      ['fractional pid', JSON.stringify(goodInfo({ pid: 1.5 }))],
      ['zero pid', JSON.stringify(goodInfo({ pid: 0 }))],
      ['negative pid', JSON.stringify(goodInfo({ pid: -3 }))],
    ];
    for (const [name, content] of cases) {
      const home = tmpHome();
      writeRelayJson(home, content);
      const { fn, calls } = recordingFetch();
      const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
      expect(e.reason, name).toBe('bad_file');
      expect(e.message, name).toContain('frapto-relay serve');
      expect(e.message, name).not.toContain(SENTINEL);
      expect(e.message, name).not.toContain(home);
      expect(calls, name).toEqual([]);
    }
  });

  it('a file of exactly 64 KiB is read, one byte more is not', async () => {
    const pad = (n: number) => {
      const body = JSON.stringify(goodInfo({ relay_version: '' }));
      return body.replace('"relay_version":""', `"relay_version":"${'x'.repeat(n)}"`);
    };
    const room = 64 * 1024 - Buffer.byteLength(pad(0));
    const home = tmpHome();
    writeRelayJson(home, pad(room));
    expect(Buffer.byteLength(pad(room))).toBe(64 * 1024);
    const { fn } = recordingFetch();
    expect((await discoverRelay({ ...base(home), fetch: fn })).source).toBe('file');
    const home2 = tmpHome();
    writeRelayJson(home2, pad(room + 1));
    expect((await failure(discoverRelay({ ...base(home2), fetch: fn }))).reason).toBe('bad_file');
  });

  it('unknown fields are ignored and optional ones may be absent', async () => {
    const home = tmpHome();
    writeRelayJson(home, {
      version: 1,
      pid: process.pid,
      base_url: 'http://127.0.0.1:4141',
      token: SENTINEL,
      future: { a: 1 },
    });
    const c = await discoverRelay({ ...base(home), fetch: recordingFetch().fn });
    expect(c.mode).toBeUndefined();
    expect(c.relayVersion).toBeUndefined();
    expect(c.pid).toBe(process.pid);
  });
});

describe('discoverRelay: nothing leaks', () => {
  function everyString(e: unknown): string[] {
    const err = e as Error;
    return [
      err.message,
      err.name,
      err.stack ?? '',
      String(err),
      inspect(err, { depth: 6, showHidden: true }),
      JSON.stringify(err, Object.getOwnPropertyNames(err)),
    ];
  }

  it('no error message, warning or JSON.stringify(connection) contains the token or the file text', async () => {
    const seen: string[] = [];
    const text = (c: RelayConnection) => [
      JSON.stringify(c),
      inspect(c, { depth: 6, showHidden: true }),
      String(c.token),
      `${c.token}`,
      ...c.warnings,
      JSON.stringify(c.token),
      inspect(c.token),
    ];
    // success (file, loose permissions, env)
    if (POSIX) {
      const loose = tmpHome();
      writeRelayJson(loose, goodInfo(), 0o644);
      seen.push(...text(await discoverRelay({ ...base(loose), fetch: recordingFetch().fn })));
    }
    const ok = tmpHome();
    writeRelayJson(ok, goodInfo());
    seen.push(...text(await discoverRelay({ ...base(ok), fetch: recordingFetch().fn })));
    seen.push(
      ...text(
        await discoverRelay({
          ...base(ok),
          env: {
            FRAPTO_HOME: ok,
            FRAPTO_RELAY_URL: 'https://relay.example.com',
            FRAPTO_RELAY_TOKEN: SENTINEL,
          },
          fetch: recordingFetch().fn,
        }),
      ),
    );
    // every failure
    const fails: (() => Promise<unknown>)[] = [];
    const file =
      (c: FileInfo | string, o: Partial<Parameters<typeof discoverRelay>[0]> = {}) =>
      () => {
        const h = tmpHome();
        writeRelayJson(h, c);
        return discoverRelay({ ...base(h), fetch: recordingFetch().fn, ...o });
      };
    fails.push(
      file(goodInfo({ version: 2 })),
      file(goodInfo({ base_url: 'http://evil.example' })),
      file(goodInfo({ base_url: 'http://u:p@127.0.0.1' })),
      file(`junk ${SENTINEL}`),
      file(`{"token":"${SENTINEL}",`),
      file(goodInfo({ pid: 99999999 }), { pidAlive: () => false }),
      file(goodInfo(), { fetch: recordingFetch(() => new Response('x', { status: 500 })).fn }),
      file(goodInfo(), {
        fetch: async () => {
          throw new TypeError(`fetch failed for ${SENTINEL}`);
        },
      }),
      async () => {
        const spy = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
        try {
          return await file(goodInfo())();
        } finally {
          spy.mockRestore();
        }
      },
      () =>
        discoverRelay({
          ...base(tmpHome()),
          env: {
            FRAPTO_RELAY_URL: 'http://evil.example',
            FRAPTO_RELAY_TOKEN: SENTINEL,
            FRAPTO_HOME: tmpHome(),
          },
          fetch: recordingFetch().fn,
        }),
      () =>
        discoverRelay({
          ...base(tmpHome()),
          env: { FRAPTO_RELAY_URL: 'http://127.0.0.1:1' },
          fetch: recordingFetch().fn,
        }),
      () =>
        discoverRelay({
          ...base(tmpHome()),
          env: {
            FRAPTO_RELAY_URL: 'http://127.0.0.1:1',
            FRAPTO_RELAY_TOKEN: `${SENTINEL}\n` + 'x y',
          },
          fetch: recordingFetch().fn,
        }),
    );
    for (const f of fails) {
      let threw: unknown;
      try {
        await f();
      } catch (e) {
        threw = e;
      }
      expect(threw).toBeInstanceOf(RelayUnavailableError);
      seen.push(...everyString(threw));
    }
    expect(seen.length).toBeGreaterThan(40);
    for (const s of seen) {
      expect(s).not.toContain(SENTINEL);
      expect(s).not.toContain('SENTINEL');
      expect(s).not.toContain('frl_');
    }
  });

  it('a failed health request does not carry the transport error (it may quote the request)', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo());
    const e = await failure(
      discoverRelay({
        ...base(home),
        fetch: async () => {
          throw Object.assign(new TypeError(`boom ${SENTINEL}`), { cause: new Error(SENTINEL) });
        },
      }),
    );
    expect((e as { cause?: unknown }).cause).toBeUndefined();
  });
});

/** A server that is not the relay: it answers whatever it is given on every path. */
async function foreignServer(
  answer: (res: import('node:http').ServerResponse) => void,
): Promise<{ baseUrl: string; seen: Record<string, string | string[] | undefined>[] }> {
  const seen: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    seen.push({ ...req.headers });
    answer(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

describe('discoverRelay: the answer must come from a relay', () => {
  const impostors: [string, (res: import('node:http').ServerResponse) => void][] = [
    [
      'a dev server answering 200 <html> everywhere',
      (res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body>vite</body></html>');
      },
    ],
    [
      '200 JSON of the wrong shape',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      },
    ],
    [
      'status ok without a version',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
      },
    ],
    [
      'a version that is not a string',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok","version":42}');
      },
    ],
    [
      'a version with control characters',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', version: 'v1\u001b[2J' }));
      },
    ],
    [
      'status other than ok',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"starting","version":"1.2.3"}');
      },
    ],
    [
      'the right JSON with the wrong content type',
      (res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('{"status":"ok","version":"1.2.3"}');
      },
    ],
    [
      'JSON that is not an object',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('["ok"]');
      },
    ],
    [
      'a huge body',
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        let sent = 0;
        const pump = () => {
          while (sent < 64 * 1024 * 1024) {
            sent += chunk.length;
            if (!res.write(chunk)) return void res.once('drain', pump);
          }
          res.end('}'); // valid JSON, but 64 MiB of it
        };
        res.write('{"status":"ok","version":"1.2.3"');
        pump();
      },
    ],
  ];
  for (const [name, answer] of impostors) {
    it(`is refused: ${name}`, async () => {
      const f = await foreignServer(answer);
      const home = tmpHome();
      writeRelayJson(home, goodInfo({ base_url: f.baseUrl }));
      const t0 = Date.now();
      const e = await failure(discoverRelay(base(home)));
      expect(e.reason).toBe('not_a_relay');
      expect(e.detail).toBe('not_a_relay');
      expect(e.message).toContain('frapto-relay');
      expect(e.message).not.toContain(SENTINEL);
      expect(Date.now() - t0).toBeLessThan(3000);
      // nothing was sent that could carry the token
      expect(f.seen.length).toBeGreaterThan(0);
      for (const h of f.seen) expect(h['authorization']).toBeUndefined();
      // and the same through the environment
      const viaEnv = await failure(
        discoverRelay({
          env: { FRAPTO_RELAY_URL: f.baseUrl, FRAPTO_RELAY_TOKEN: SENTINEL },
          platform: process.platform,
        }),
      );
      expect(viaEnv.reason).toBe('not_a_relay');
      for (const h of f.seen) expect(h['authorization']).toBeUndefined();
    });
  }

  it('a body that stalls after the headers is unhealthy within the deadline', async () => {
    const f = await foreignServer((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":"ok",'); // and then nothing
    });
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ base_url: f.baseUrl }));
    const t0 = Date.now();
    const e = await failure(discoverRelay({ ...base(home), timeoutMs: 150 }));
    expect(e.reason).toBe('unhealthy');
    expect(e.detail).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('the genuine answer is accepted, with a charset on the content type', async () => {
    const f = await foreignServer((res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"status":"ok","version":"1.2.3"}\n');
    });
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ base_url: f.baseUrl }));
    expect((await discoverRelay(base(home))).source).toBe('file');
  });

  it('relay.json naming a relay version that is not the one answering is refused', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ relay_version: '1.2.3' }));
    const other = recordingFetch(() => Response.json({ status: 'ok', version: '9.9.9' }));
    const e = await failure(discoverRelay({ ...base(home), fetch: other.fn }));
    expect(e.reason).toBe('not_a_relay');
    expect(e.detail).toBe('version_mismatch');
    expect(e.message).not.toContain('9.9.9');
    // without a relay_version in the file there is nothing to compare; the environment has none either
    const bare = tmpHome();
    writeRelayJson(bare, {
      version: 1,
      pid: process.pid,
      base_url: 'http://127.0.0.1:4141',
      token: SENTINEL,
    });
    expect((await discoverRelay({ ...base(bare), fetch: other.fn })).source).toBe('file');
    const viaEnv = await discoverRelay({
      env: { FRAPTO_RELAY_URL: 'https://relay.example.com', FRAPTO_RELAY_TOKEN: SENTINEL },
      fetch: other.fn,
    });
    expect(viaEnv.source).toBe('env');
  });
});

describe('discoverRelay: machine-readable detail and the directory searched', () => {
  it('names the case without putting a path into the message', async () => {
    const home = tmpHome();
    const run = join(home, 'run');
    const none = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect([none.reason, none.detail, none.searchedDir]).toEqual(['not_running', 'no_file', run]);
    expect(none.message).not.toContain(run);

    writeRelayJson(home, goodInfo());
    const stale = await failure(
      discoverRelay({ ...base(home), fetch: recordingFetch().fn, pidAlive: () => false }),
    );
    expect([stale.reason, stale.detail, stale.searchedDir]).toEqual([
      'not_running',
      'stale_pid',
      run,
    ]);

    const refused = await failure(
      discoverRelay({
        ...base(home),
        fetch: async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        },
      }),
    );
    expect([refused.reason, refused.detail]).toEqual(['not_running', 'refused']);
    const status = await failure(
      discoverRelay({
        ...base(home),
        fetch: recordingFetch(() => new Response('x', { status: 502 })).fn,
      }),
    );
    expect([status.reason, status.detail]).toEqual(['unhealthy', 'status']);
    // a rejection nobody recognises (a redirect refusal looks like this) is not "not running"
    const odd = await failure(
      discoverRelay({
        ...base(home),
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    );
    expect([odd.reason, odd.detail]).toEqual(['unhealthy', 'transport']);
    for (const e of [stale, refused, status, odd]) {
      expect(e.message).not.toContain(run);
      expect(e.message).not.toContain(home);
    }
  });

  it('a file that is unusable still says where it looked; the environment has no directory', async () => {
    const home = tmpHome();
    writeRelayJson(home, 'garbage');
    const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect(e.searchedDir).toBe(join(home, 'run'));
    const env = await failure(
      discoverRelay({
        env: { FRAPTO_RELAY_URL: 'http://127.0.0.1:1' },
        platform: process.platform,
      }),
    );
    expect(env.searchedDir).toBeUndefined();
  });

  it('a rewritten address in relay.json says the file may have been modified', async () => {
    const home = tmpHome();
    writeRelayJson(home, goodInfo({ base_url: 'http://attacker.example:4141' }));
    const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect(e.message).toMatch(/modified/i);
  });

  it('a relay listening on all interfaces gets a message that helps', async () => {
    for (const base_url of ['http://0.0.0.0:4141', 'http://[::]:4141']) {
      const home = tmpHome();
      writeRelayJson(home, goodInfo({ base_url }));
      const { fn, calls } = recordingFetch();
      const e = await failure(discoverRelay({ ...base(home), fetch: fn }));
      expect(e.reason).toBe('insecure_url');
      expect(e.message).toMatch(/all interfaces/i);
      expect(e.message).toContain('127.0.0.1');
      expect(calls).toEqual([]);
    }
  });
});

describe('discoverRelay: more input edges', () => {
  it('a byte order mark is refused, as Go refuses it', async () => {
    const home = tmpHome();
    writeRelayJson(
      home,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(goodInfo()))]),
    );
    const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
    expect(e.reason).toBe('bad_file');
  });

  it.skipIf(!POSIX)(
    'without process.getuid the owner cannot be checked, so the file is refused',
    async () => {
      const home = tmpHome();
      writeRelayJson(home, goodInfo());
      const original = process.getuid;
      const loose = process as unknown as { getuid: unknown };
      loose.getuid = undefined; // simulating a runtime that has no getuid
      try {
        const e = await failure(discoverRelay({ ...base(home), fetch: recordingFetch().fn }));
        expect(e.reason).toBe('bad_file');
        expect(e.message).toMatch(/owned|owner/i);
      } finally {
        loose.getuid = original;
      }
    },
  );

  it('environment mode does not read relay.json at all', async () => {
    const home = tmpHome();
    writeRelayJson(home, `garbage ${SENTINEL}`, 0o666);
    const c = await discoverRelay({
      ...base(home),
      env: {
        FRAPTO_HOME: home,
        FRAPTO_RELAY_URL: 'http://127.0.0.1:5555',
        FRAPTO_RELAY_TOKEN: SENTINEL,
      },
      fetch: recordingFetch().fn,
    });
    expect(c.source).toBe('env');
    expect(c.warnings).toEqual([]);
  });

  it('an https URL from the environment keeps its path prefix and loses the trailing slash', async () => {
    const { fn, calls } = recordingFetch();
    const c = await discoverRelay({
      env: { FRAPTO_RELAY_URL: 'https://gw.example.com/frapto//', FRAPTO_RELAY_TOKEN: SENTINEL },
      fetch: fn,
    });
    expect(c.baseUrl).toBe('https://gw.example.com/frapto');
    expect(calls[0]?.url).toBe('https://gw.example.com/frapto/admin/v1/health');
  });

  it('Node-normalised spellings of loopback are judged by what Node will connect to', async () => {
    const env = (u: string) => ({ FRAPTO_RELAY_URL: u, FRAPTO_RELAY_TOKEN: SENTINEL });
    const c = await discoverRelay({ env: env('http://127.1:4141'), fetch: recordingFetch().fn });
    expect(c.baseUrl).toBe('http://127.0.0.1:4141');
    for (const u of [
      'http://[::ffff:127.0.0.1]:4141',
      'http://localhost.:4141',
      'http://127.0.0.2:4141',
    ]) {
      const e = await failure(discoverRelay({ env: env(u), fetch: recordingFetch().fn }));
      expect(e.reason, u).toBe('insecure_url');
    }
  });

  it.skipIf(!POSIX)(
    'a symlinked parent directory works (only the file itself must be regular)',
    async () => {
      const real = tmpHome();
      writeRelayJson(real, goodInfo());
      const home = tmpHome();
      symlinkSync(join(real, 'run'), join(home, 'run'));
      expect((await discoverRelay({ ...base(home), fetch: recordingFetch().fn })).source).toBe(
        'file',
      );
    },
  );
});
