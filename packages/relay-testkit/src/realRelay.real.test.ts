// SPDX-License-Identifier: Apache-2.0
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startFakeRelay } from './fakeRelay';
import { startFakeUpstream, type FakeUpstream } from './fakeUpstream';
import { buildRelay, startRealRelay, upstreamRelayConfig, type RunningRelay } from './realRelay';
import { relayError } from './scripted';
import { RELAY_PID_FILE, makeTempDir, reapStaleTempDirs, removeTempDir } from './tempdirs';
import { jsonOf, readSse, textOf, toolArgs, toolFragments } from './sseTestUtil';

const IS_LINUX = process.platform === 'linux';
let bin = '';
beforeAll(async () => {
  bin = await buildRelay();
}, 300_000);

const relays: RunningRelay[] = [];
const upstreams: FakeUpstream[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const r of relays.splice(0)) await r.dispose();
  for (const u of upstreams.splice(0)) await u.stop();
  for (const d of dirs.splice(0)) removeTempDir(d);
});
async function startPair(): Promise<{ relay: RunningRelay; up: FakeUpstream }> {
  const up = await startFakeUpstream();
  upstreams.push(up);
  const relay = await startRealRelay({ config: (p) => upstreamRelayConfig(p, up.baseUrl) });
  relays.push(relay);
  return { relay, up };
}

const chat = (r: { baseUrl: string; token: string }, body: unknown, token: string = r.token) =>
  fetch(`${r.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const hello = { model: 'main', stream: true, messages: [{ role: 'user', content: 'hello' }] };

function pidOf(r: RunningRelay): number {
  return JSON.parse(readFileSync(r.discoveryPath, 'utf8')).pid as number;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until(what: string, f: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
const testkitDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith('frapto-testkit-'));

describe('buildRelay', () => {
  it('builds once per process and returns an executable', async () => {
    expect(bin).not.toBe('');
    expect(statSync(bin).isFile()).toBe(true);
    expect(await buildRelay()).toBe(bin);
  });

  it('returns FRAPTO_E2E_RELAY_BIN without building when it is set', async () => {
    const prev = process.env['FRAPTO_E2E_RELAY_BIN'];
    process.env['FRAPTO_E2E_RELAY_BIN'] = '/prebuilt/frapto-relay';
    try {
      expect(await buildRelay()).toBe('/prebuilt/frapto-relay');
    } finally {
      if (prev === undefined) delete process.env['FRAPTO_E2E_RELAY_BIN'];
      else process.env['FRAPTO_E2E_RELAY_BIN'] = prev;
    }
  });
});

describe('upstreamRelayConfig', () => {
  it('names the provider "up", the route "main" and sets it as the chat default', () => {
    const c = upstreamRelayConfig(4242, 'http://127.0.0.1:9/v1');
    expect(c).toContain('version = 1');
    expect(c).toContain('listen = "127.0.0.1:4242"');
    expect(c).toContain('type = "openai-compat"');
    expect(c).toContain('base_url = "http://127.0.0.1:9/v1"');
    expect(c).toContain('keys = []');
    expect(c).toContain('name = "main"');
    expect(c).toContain('chat = "main"');
  });
});

describe('startRealRelay with a fake upstream', () => {
  it('fakeUpstream is accepted by the real relay: a chat through startRealRelay reaches the upstream and the answer comes back', async () => {
    const { relay, up } = await startPair();
    up.script([{ kind: 'text', text: 'pong from the upstream', chunks: 3 }]);
    const res = await chat(relay, hello);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frapto-route')).toBe('main');
    expect(res.headers.get('x-frapto-target')).toBe('up/m');
    const sse = await readSse(res);
    expect(sse.sawDone).toBe(true);
    expect(textOf(sse)).toBe('pong from the upstream');
    const q = up.requests.filter((x) => x.path === '/v1/chat/completions');
    expect(q).toHaveLength(1);
    expect((q[0]!.body as { model: string }).model).toBe('m');
    expect((q[0]!.body as { messages: unknown }).messages).toEqual(hello.messages);
    // The relay's own token is for its clients, never for the provider.
    expect(JSON.stringify(q[0]!.headers)).not.toContain(relay.token);
  }, 30_000);

  it('carries a scripted tool call through the real relay intact', async () => {
    const { relay, up } = await startPair();
    up.script([
      {
        kind: 'tool_calls',
        calls: [{ name: 'read_file', args: { path: 'src/a.ts' }, id: 'call_7' }],
      },
    ]);
    const sse = await readSse(await chat(relay, hello));
    expect(toolFragments(sse)[0]).toMatchObject({
      index: 0,
      id: 'call_7',
      function: { name: 'read_file' },
    });
    expect(JSON.parse(toolArgs(sse, 0))).toEqual({
      path: 'src/a.ts',
    });
    expect(sse.sawDone).toBe(true);
  }, 30_000);

  it('matches the real relay on the 401 body, the X-Frapto-* header names and the stream-error chunk', async () => {
    const { relay, up } = await startPair();
    const fake = await startFakeRelay();
    try {
      fake.script([{ kind: 'text', text: 'x' }]);
      up.script([{ kind: 'text', text: 'x' }]);

      // 401: same status, content type and body, for a wrong token.
      const wrong = 'frl_' + 'q'.repeat(43);
      const [rb, fb] = [await chat(relay, hello, wrong), await chat(fake, hello, wrong)];
      expect(fb.status).toBe(rb.status);
      expect(fb.headers.get('content-type')).toBe(rb.headers.get('content-type'));
      expect(await fb.json()).toEqual(await rb.json());

      // Header names on a clean answer.
      const [r1, f1] = [await chat(relay, hello), await chat(fake, hello)];
      await Promise.all([r1.text(), f1.text()]);
      const names = (h: Headers) => [...h.keys()].filter((k) => k.startsWith('x-frapto-')).sort();
      expect(names(f1.headers)).toEqual(names(r1.headers));

      // A mid-stream failure: the relay's last chunk and ours are the same document.
      up.script([{ kind: 'drop', afterChunks: 2 }]);
      const real = await readSse(await chat(relay, hello));
      expect(real.sawDone).toBe(false);
      const realErr = real.events.at(-1)!;
      expect(realErr.frapto).toEqual({ partial: true });
      fake.script([{ kind: 'partial_error', afterChunks: 2, message: realErr.error!.message }]);
      const mine = await readSse(await chat(fake, hello));
      expect(mine.events.at(-1)).toEqual(realErr);
    } finally {
      await fake.stop();
    }
  }, 30_000);

  it('passes an upstream http_error through as the relay does (400 -> bad_request)', async () => {
    const { relay, up } = await startPair();
    up.script([
      {
        kind: 'http_error',
        status: 400,
        body: { error: { message: 'bad input', type: 'invalid_request_error' } },
      },
    ]);
    const res = await chat(relay, hello);
    expect(res.status).toBe(400);
    expect((await jsonOf<{ error: { type: string } }>(res)).error.type).toBe('bad_request');
  }, 30_000);
});

describe('fidelity of relayError against the real relay', () => {
  it('matches what the real relay answers for upstream failures, unknown models and bad bodies', async () => {
    const { relay, up } = await startPair();
    const ID = /^req_[0-9A-Z]{26}$/;

    // An upstream 429 / 500 is never passed through: 503 all_targets_failed with the attempts.
    for (const [status, klass] of [
      [429, 'rate_limited'],
      [500, 'server'],
    ] as const) {
      up.script([{ kind: 'http_error', status, body: { error: { message: 'x' } } }]);
      const res = await chat(relay, hello);
      expect(res.status).toBe(503);
      expect(res.headers.get('x-frapto-request-id')).toMatch(ID);
      const body = await jsonOf<{ error: { attempts: { target: string; class: string }[] } }>(res);
      const attempts = body.error.attempts;
      expect(attempts.length).toBeGreaterThan(0);
      for (const a of attempts) expect(a).toEqual({ target: 'up/m', class: klass });
      expect(body).toEqual(relayError.allTargetsFailed(attempts).body);
    }

    // Upstream 400: the relay's own bad_request carrying the upstream's text.
    const upstreamBody = { error: { message: 'bad input', type: 'x' } };
    up.script([{ kind: 'http_error', status: 400, body: upstreamBody }]);
    const bad = await chat(relay, hello);
    expect(bad.status).toBe(400);
    // The message is the upstream's body text, verbatim.
    expect(await bad.json()).toEqual(relayError.badRequest(JSON.stringify(upstreamBody)).body);

    // Unknown model, with a request id.
    const nf = await chat(relay, { ...hello, model: 'nope' });
    expect(nf.status).toBe(404);
    expect(nf.headers.get('x-frapto-request-id')).toMatch(ID);
    expect(await nf.json()).toEqual(relayError.modelNotFound().body);

    // A body that is not JSON, and the 401 (which carries no request id).
    const notJson = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}` },
      body: 'not json',
    });
    const fake = await startFakeRelay();
    try {
      const mine = await fetch(`${fake.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fake.token}` },
        body: 'not json',
      });
      expect(notJson.status).toBe(400);
      expect(mine.status).toBe(400);
      expect(await mine.json()).toEqual(await notJson.json());
      const unauth = await chat(relay, hello, 'frl_' + 'q'.repeat(43));
      await unauth.text();
      expect(unauth.headers.get('x-frapto-request-id')).toBeNull();
    } finally {
      await fake.stop();
    }
  }, 30_000);

  it('a failure before the first upstream chunk is a JSON 503, never a 200 stream with an error chunk', async () => {
    const { relay, up } = await startPair();
    up.script([{ kind: 'drop', afterChunks: 0 }]);
    const res = await chat(relay, hello);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe(
      'all_targets_failed',
    );
  }, 30_000);

  it('sends the usage chunk only when the request asks for it, as the relay passes it through', async () => {
    const { relay, up } = await startPair();
    up.script([{ kind: 'text', text: 'abc', usage: { prompt: 5, completion: 3 } }]);
    const without = await readSse(await chat(relay, hello));
    expect(without.events.some((e) => e.usage)).toBe(false);
    const wanted = await readSse(
      await chat(relay, { ...hello, stream_options: { include_usage: true } }),
    );
    expect(wanted.events.at(-1)!.usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 3 });
    // The request the relay forwarded kept the option.
    const forwarded = up.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!;
    expect((forwarded.body as { stream_options?: unknown }).stream_options).toEqual({
      include_usage: true,
    });
  }, 30_000);

  it('a client that leaves while the upstream stalls cancels the upstream request (observable)', async () => {
    const { relay, up } = await startPair();
    up.script([{ kind: 'text', text: 'abcdef', chunks: 6, stallAfterChunks: 2 }]);
    const ac = new AbortController();
    const res = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(hello),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    const rec = up.requests.filter((r) => r.path === '/v1/chat/completions').at(-1)!;
    await Promise.race([
      rec.closed,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('upstream never saw the cancel')), 5000),
      ),
    ]);
    expect(rec.aborted).toBe(true);
  }, 30_000);

  it('does not forward an upstream comment line (": ping") to the client', async () => {
    const { relay, up } = await startPair();
    up.script([
      {
        kind: 'raw',
        events: [
          ': ping\n\n',
          {
            choices: [
              { index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null },
            ],
          },
          ': ping\n\n',
          { choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }] },
        ],
        done: true,
      },
    ]);
    const sse = await readSse(await chat(relay, hello));
    expect(textOf(sse)).toBe('ab');
    expect(sse.raw).not.toContain('ping');
  }, 30_000);
});

describe('startRealRelay lifecycle', () => {
  it('realRelay rotateToken changes the token and relay.json', async () => {
    const { relay } = await startPair();
    const old = relay.token;
    expect(readFileSync(relay.discoveryPath, 'utf8')).toContain(old);
    await relay.rotateToken();
    expect(relay.token).not.toBe(old);
    expect(relay.token).toMatch(/^frl_[0-9A-Za-z]{43}$/);
    const info = JSON.parse(readFileSync(relay.discoveryPath, 'utf8'));
    expect(info.token).toBe(relay.token);
    // The relay now refuses the old token and takes the new one.
    const auth = (t: string) =>
      fetch(`${relay.baseUrl}/admin/v1/health?deep=true`, {
        headers: { authorization: `Bearer ${t}` },
      });
    const [o, n] = [await auth(old), await auth(relay.token)];
    await Promise.all([o.text(), n.text()]);
    expect(o.status).toBe(401);
    expect(n.status).toBe(200);
  }, 30_000);

  it('kill leaves relay.json behind and restart replaces it with a new token on the same port', async () => {
    const { relay } = await startPair();
    const [pid, token, port] = [pidOf(relay), relay.token, relay.port];
    await relay.kill();
    expect(alive(pid)).toBe(false);
    expect(existsSync(relay.discoveryPath)).toBe(true); // a crash leaves it
    await relay.restart();
    expect(relay.token).not.toBe(token);
    expect(relay.port).toBe(port);
    expect(relay.baseUrl).toContain(`:${port}`);
    expect(pidOf(relay)).not.toBe(pid);
    const h = await fetch(`${relay.baseUrl}/admin/v1/health`);
    expect(h.status).toBe(200);
    await h.text();
  }, 30_000);

  it('realRelay.dispose removes its temp dir and kills the process', async () => {
    const { relay } = await startPair();
    const pid = pidOf(relay);
    const root = dirname(relay.home);
    expect(existsSync(root)).toBe(true);
    expect(alive(pid)).toBe(true);
    await relay.dispose();
    expect(alive(pid)).toBe(false);
    expect(existsSync(root)).toBe(false);
    await relay.dispose(); // idempotent
  }, 30_000);

  it('exposes stdout/stderr and the paths of config and relay.json', async () => {
    const { relay } = await startPair();
    expect(relay.configPath).toBe(join(relay.home, 'config', 'config.toml'));
    expect(relay.discoveryPath).toBe(join(relay.home, 'run', 'relay.json'));
    expect(relay.port).toBeGreaterThan(0);
    expect(new URL(relay.baseUrl).port).toBe(String(relay.port));
    // The relay picks its own port (listen = :0), so there is no free-port race.
    expect(readFileSync(relay.configPath, 'utf8')).toContain('listen = "127.0.0.1:0"');
    await until('relay log', () => relay.stdout().length + relay.stderr().length > 0);
    // The relay's own logs never carry the token.
    expect(relay.stdout() + relay.stderr()).not.toContain(relay.token);
    if (process.platform !== 'win32') {
      expect(statSync(relay.discoveryPath).mode & 0o777).toBe(0o600);
    }
  }, 30_000);

  it('gives the relay an allow-listed environment, not the whole one', async () => {
    if (!IS_LINUX) return; // reads /proc/<pid>/environ
    const prev = { a: process.env['FRAPTO_LEAK_PROBE'], b: process.env['OPENAI_API_KEY'] };
    process.env['FRAPTO_LEAK_PROBE'] = 'leak-1';
    process.env['OPENAI_API_KEY'] = 'leak-2';
    try {
      const up = await startFakeUpstream();
      upstreams.push(up);
      const relay = await startRealRelay({
        config: (p) => upstreamRelayConfig(p, up.baseUrl),
        env: { FRAPTO_TEST_EXTRA: 'extra-1' },
      });
      relays.push(relay);
      const env = readFileSync(`/proc/${pidOf(relay)}/environ`, 'utf8').split('\0');
      const dump = env.join('\n');
      expect(dump).not.toContain('leak-1');
      expect(dump).not.toContain('leak-2');
      expect(env).toContain(`FRAPTO_HOME=${relay.home}`);
      expect(env).toContain('FRAPTO_SECRETS_BACKEND=file');
      expect(env).toContain(`HOME=${dirname(relay.home)}`);
      expect(env).toContain('FRAPTO_TEST_EXTRA=extra-1');
    } finally {
      for (const [k, v] of [
        ['FRAPTO_LEAK_PROBE', prev.a],
        ['OPENAI_API_KEY', prev.b],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 30_000);

  it('writes a pid record the reaper can verify (pid, binary, and a start time where there is no /proc)', async () => {
    const { relay } = await startPair();
    const rec = JSON.parse(readFileSync(join(dirname(relay.home), RELAY_PID_FILE), 'utf8')) as {
      pid: number;
      bin: string;
      start?: string;
    };
    expect(rec.pid).toBe(pidOf(relay));
    expect(rec.bin).toBe(bin);
    if (!IS_LINUX) expect(rec.start).toBeTruthy();
    await relay.kill();
    await relay.restart();
    const again = JSON.parse(readFileSync(join(dirname(relay.home), RELAY_PID_FILE), 'utf8'));
    expect(again.pid).toBe(pidOf(relay));
    expect(again.pid).not.toBe(rec.pid);
  }, 30_000);

  it('a binary that cannot be started fails at once with the cause, not after a 10 s timeout', async () => {
    const prev = process.env['FRAPTO_E2E_RELAY_BIN'];
    process.env['FRAPTO_E2E_RELAY_BIN'] = join(tmpdir(), 'frapto-testkit-no-such-binary');
    const before = testkitDirs();
    try {
      const t0 = Date.now();
      const err = await startRealRelay({
        config: (p) => upstreamRelayConfig(p, 'http://127.0.0.1:9/v1'),
      }).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toMatch(/ENOENT|could not start/);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(testkitDirs()).toEqual(before);
    } finally {
      if (prev === undefined) delete process.env['FRAPTO_E2E_RELAY_BIN'];
      else process.env['FRAPTO_E2E_RELAY_BIN'] = prev;
    }
  }, 30_000);

  it('a config function that throws leaves no directory behind', async () => {
    const before = testkitDirs();
    await expect(
      startRealRelay({
        config: () => {
          throw new Error('bad config');
        },
      }),
    ).rejects.toThrow('bad config');
    expect(testkitDirs()).toEqual(before);
  }, 30_000);

  it('a config the relay rejects fails the start with its output and leaves no directory or process', async () => {
    const before = testkitDirs();
    const err = await startRealRelay({ config: 'version = 99\n' }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toMatch(/exited/);
    expect(testkitDirs()).toEqual(before);
  }, 30_000);
});

// A test run that dies must not leave a relay or its directory behind.
describe('crash paths', () => {
  const HOOK = `
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (!spec.startsWith('.')) throw e;
    for (const alt of [spec.replace(/\\.js$/, '.ts'), spec + '.ts']) {
      try { return await next(alt, ctx); } catch {}
    }
    throw e;
  }
}`;

  /** Starts a relay in a child node process; resolves with what it reports once ready. */
  function runChild(mode: 'exit' | 'throw' | 'wait') {
    const scratch = makeTempDir('frapto-testkit-child-');
    dirs.push(scratch);
    const script = join(scratch, 'child.mjs');
    const index = pathToFileURL(join(import.meta.dirname, 'index.ts')).href;
    writeFileSync(
      script,
      `import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(HOOK)}));
const kit = await import(${JSON.stringify(index)});
const r = await kit.startRealRelay({ config: (p) => kit.upstreamRelayConfig(p, 'http://127.0.0.1:9/v1') });
const pid = JSON.parse(readFileSync(r.discoveryPath, 'utf8')).pid;
console.log(JSON.stringify({ ready: true, pid, root: dirname(r.home) }));
const mode = process.argv[2];
if (mode === 'exit') process.exit(3);
if (mode === 'throw') setTimeout(() => { throw new Error('boom'); }, 20);
else setInterval(() => {}, 1000);
`,
    );
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', script, mode],
      {
        env: { PATH: process.env['PATH'] ?? '', FRAPTO_E2E_RELAY_BIN: bin },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr.on('data', (b: Buffer) => (err += b.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) =>
      child.once('exit', (code, signal) => res({ code, signal })),
    );
    const ready = (async () => {
      await until('child ready', () => out.includes('"ready"') || err.length > 0, 20_000);
      if (!out.includes('"ready"')) throw new Error(`child failed: ${err}`);
      return JSON.parse(out.split('\n')[0]!) as { pid: number; root: string };
    })();
    return { child, ready, exited };
  }

  for (const mode of ['exit', 'throw'] as const) {
    it(`cleans up a relay and its directory when the process ends by ${mode === 'exit' ? 'process.exit' : 'an uncaught error'}`, async () => {
      const c = runChild(mode);
      const info = await c.ready;
      await c.exited;
      await until('relay gone', () => !alive(info.pid));
      expect(existsSync(info.root)).toBe(false);
    }, 60_000);
  }

  it('cleans up when the process is terminated by SIGTERM (Ctrl-C of a test run)', async () => {
    const c = runChild('wait');
    const info = await c.ready;
    expect(alive(info.pid)).toBe(true);
    c.child.kill('SIGTERM');
    const res = await c.exited;
    expect(res.signal).toBe('SIGTERM'); // still dies of the signal, not swallowed
    await until('relay gone', () => !alive(info.pid));
    expect(existsSync(info.root)).toBe(false);
  }, 60_000);

  it('the reaper removes what a SIGKILLed run left behind, relay included', async () => {
    if (!IS_LINUX && process.platform !== 'darwin') return;
    const c = runChild('wait');
    const info = await c.ready;
    c.child.kill('SIGKILL'); // no handler can run
    await c.exited;
    expect(alive(info.pid)).toBe(true); // the orphan
    expect(existsSync(info.root)).toBe(true);
    const reaped = reapStaleTempDirs({ now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(reaped).toContain(info.root);
    await until('orphan gone', () => !alive(info.pid));
    expect(existsSync(info.root)).toBe(false);
  }, 60_000);

  it("the reaper leaves a live owner's relay alone", async () => {
    const { relay } = await startPair();
    const pid = pidOf(relay);
    const reaped = reapStaleTempDirs({ now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(reaped).not.toContain(dirname(relay.home));
    expect(alive(pid)).toBe(true);
  }, 30_000);
});
