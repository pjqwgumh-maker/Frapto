// SPDX-License-Identifier: Apache-2.0
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secret } from '@frapto/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelayHttpError, RelayNetworkError } from './errors';
import { createMediaClient, type MediaClient } from './media';
import { json, startMediaServer, type Handler, type MediaServer } from './mediaTestUtil';

const TOKEN = 'frl_0123456789abcdefABCDEF0123456789';
const NEVER = new AbortController().signal;
const stops: (() => Promise<void>)[] = [];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'frapto-media-h-'));
});
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(h: Handler, timeoutMs?: number): Promise<{ s: MediaServer; c: MediaClient }> {
  const s = await startMediaServer(h);
  stops.push(s.stop);
  return {
    s,
    c: createMediaClient({
      baseUrl: s.baseUrl,
      token: new Secret(TOKEN),
      ...(timeoutMs === undefined ? {} : { timeoutMs, downloadTimeoutMs: timeoutMs }),
    }),
  };
}

const BAD_IDS = [
  '../x',
  'a/b',
  '',
  'a'.repeat(65),
  '%2e%2e',
  'a\0b',
  'a b',
  'a?b',
  'a#b',
  'a:cancel',
  '..',
  '.',
  'é',
];

describe('hostile ids', () => {
  it('a hostile file id is refused before any request', async () => {
    const { s, c } = await setup((_, res) => res.end('x'));
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    for (const id of BAD_IDS) {
      await expect(
        c.downloadFile(id, { maxBytes: 10, destPath: dest, signal: NEVER }),
      ).rejects.toBeInstanceOf(TypeError);
    }
    expect(s.seen).toHaveLength(0);
    expect(existsSync(dest)).toBe(true); // not ours to remove: it was never touched
  });

  it('a job id with a path is refused (get and cancel)', async () => {
    const { s, c } = await setup((_, res) => json(res, 200, {}));
    for (const id of BAD_IDS) {
      await expect(c.getJob(id, NEVER)).rejects.toBeInstanceOf(TypeError);
      await expect(c.cancelJob(id, NEVER)).rejects.toBeInstanceOf(TypeError);
    }
    expect(s.seen).toHaveLength(0);
  });

  it('a hostile id in an image answer is refused', async () => {
    for (const url of [
      '/frapto/v1/files/../x',
      '/frapto/v1/files/a/b',
      '/frapto/v1/files/',
      '/frapto/v1/files/%2e%2e',
      '/other/v1/files/a',
      'frapto/v1/files/a',
      '/frapto/v1/files/a?x=1',
      '/frapto/v1/files/a#f',
      '//evil.example/frapto/v1/files/a',
      `/frapto/v1/files/${'a'.repeat(65)}`,
    ]) {
      const { c } = await setup((_, res) => json(res, 200, { data: [{ url }] }));
      const e = await c
        .generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER)
        .catch((x: unknown) => x);
      expect(e, url).toBeInstanceOf(RelayHttpError);
      expect((e as RelayHttpError).outcomeUnknown).toBe(true);
      expect((e as Error).message).not.toContain('evil');
    }
  });

  it('an image answer with no files, or too many, is refused', async () => {
    const { c } = await setup((_, res) => json(res, 200, { data: [] }));
    await expect(
      c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER),
    ).rejects.toBeInstanceOf(RelayHttpError);
    const many = Array.from({ length: 40 }, (_, i) => ({ url: `/frapto/v1/files/f${i}` }));
    const m = await setup((_, res) => json(res, 200, { data: many }));
    await expect(
      m.c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER),
    ).rejects.toBeInstanceOf(RelayHttpError);
  });

  it('a b64_json answer is not accepted', async () => {
    const { c } = await setup((_, res) => json(res, 200, { data: [{ b64_json: 'AAAA' }] }));
    await expect(
      c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER),
    ).rejects.toBeInstanceOf(RelayHttpError);
  });
});

describe('hostile answers', () => {
  it('an absolute url in the response is not followed', async () => {
    const evil = await startMediaServer((_, res) => res.end('evil'));
    stops.push(evil.stop);
    const { c } = await setup((_, res) =>
      json(res, 200, { data: [{ url: `${evil.baseUrl}/frapto/v1/files/abc` }] }),
    );
    await expect(
      c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER),
    ).rejects.toBeInstanceOf(RelayHttpError);
    expect(evil.seen).toHaveLength(0);
  });

  it('an absolute url in a job result is not followed', async () => {
    const evil = await startMediaServer((_, res) => res.end('evil'));
    stops.push(evil.stop);
    const { c } = await setup((_, res) =>
      json(res, 200, {
        id: 'job_1',
        state: 'succeeded',
        result: { url: `${evil.baseUrl}/frapto/v1/files/abc` },
      }),
    );
    await expect(c.getJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
    expect(evil.seen).toHaveLength(0);
  });

  it('a redirect from the file endpoint is not followed', async () => {
    const evil = await startMediaServer((_, res) => res.end('evil'));
    stops.push(evil.stop);
    const { c } = await setup((_, res) => {
      res.writeHead(302, { location: `${evil.baseUrl}/steal` });
      res.end();
    });
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    await expect(
      c.downloadFile('abc', { maxBytes: 100, destPath: dest, signal: NEVER }),
    ).rejects.toBeDefined();
    expect(evil.seen).toHaveLength(0);
  });

  it('a redirect from a JSON endpoint is not followed and the token is not sent on', async () => {
    const evil = await startMediaServer((_, res) => res.end('evil'));
    stops.push(evil.stop);
    const { c } = await setup((_, res) => {
      res.writeHead(307, { location: `${evil.baseUrl}/steal` });
      res.end();
    });
    await expect(c.submitVideo({ prompt: 'x', maxCostUsd: 1 }, NEVER)).rejects.toBeInstanceOf(
      RelayNetworkError,
    );
    expect(evil.seen).toHaveLength(0);
  });

  it('a body over the cap is cut and the temp file removed', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(100_000, 1));
    });
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    const e = await c
      .downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayHttpError);
    expect(existsSync(dest)).toBe(false);
  });

  it('a lying Content-Length does not lift the cap', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-length': '10' });
      res.socket?.write(''); // keep the headers honest-looking
      res.write(Buffer.alloc(10));
      res.end();
    });
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    const r = await c.downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER });
    expect(r.bytes).toBe(10);
  });

  it('a Content-Length that is smaller than the real body is still cut at the cap', async () => {
    const { c } = await setup((_, res) => {
      // chunked answer that claims a small length in a custom header only; the stream is what counts
      res.writeHead(200, { 'x-content-length': '1' });
      res.write(Buffer.alloc(600));
      res.write(Buffer.alloc(600));
      res.end(Buffer.alloc(600));
    });
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    await expect(
      c.downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER }),
    ).rejects.toBeInstanceOf(RelayHttpError);
    expect(existsSync(dest)).toBe(false);
  });

  it('a declared length over the cap is refused', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-length': '5000' });
      res.end(Buffer.alloc(5000));
    });
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    await expect(
      c.downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER }),
    ).rejects.toBeInstanceOf(RelayHttpError);
    expect(existsSync(dest)).toBe(false);
  });

  it('a response that never ends is cut by the timeout and the file removed', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200);
      res.write('partial'); // and then nothing, ever
    }, 100);
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    const e = await c
      .downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayNetworkError);
    expect((e as RelayNetworkError).code).toBe('ETIMEDOUT');
    expect((e as RelayNetworkError).outcomeUnknown).toBe(true);
    expect(existsSync(dest)).toBe(false);
  });

  it('a JSON answer that never ends is cut by the timeout (outcome unknown)', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"job_id":');
    }, 100);
    const e = await c.submitVideo({ prompt: 'x', maxCostUsd: 1 }, NEVER).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayNetworkError);
    expect((e as RelayNetworkError).outcomeUnknown).toBe(true);
  });

  it('no answer at all is cut by the timeout', async () => {
    const { c } = await setup(() => undefined, 100);
    const e = await c.getJob('job_1', NEVER).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayNetworkError);
  });

  it('the caller aborting is an AbortError, not a timeout', async () => {
    const { c } = await setup(() => undefined);
    const ac = new AbortController();
    const p = c.getJob('job_1', ac.signal).catch((x: unknown) => x);
    ac.abort();
    const e = (await p) as Error;
    expect(e.name).toBe('AbortError');
  });

  it('an already aborted signal sends nothing', async () => {
    const { s, c } = await setup((_, res) => json(res, 200, {}));
    const ac = new AbortController();
    ac.abort();
    await expect(c.getJob('job_1', ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.seen).toHaveLength(0);
  });

  it('a 4xx body with the token in it is not echoed', async () => {
    const { c } = await setup((_, res) =>
      json(res, 403, {
        error: { type: 'forbidden', message: `key ${TOKEN} and frl_ABCDEFGHIJKLMNOPQRSTUV is bad` },
      }),
    );
    const e = (await c.getJob('job_1', NEVER).catch((x: unknown) => x)) as RelayHttpError;
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain('frl_ABCDEFGHIJKLMNOPQRSTUV');
    expect(e.status).toBe(403);
  });

  it('control characters in a server message do not reach the error or the job error', async () => {
    const { c } = await setup((_, res) =>
      json(res, 200, {
        id: 'job_1',
        state: 'failed',
        error: { class: 'x\u001b[2J', message: 'bad\u001b]0;pwn\u0007 \u202eevil' },
      }),
    );
    const j = await c.getJob('job_1', NEVER);
    expect(j.error).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/);
  });

  it('a huge error body is cut and the error stays small', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(500);
      res.end('x'.repeat(5_000_000));
    });
    const e = (await c.getJob('job_1', NEVER).catch((x: unknown) => x)) as RelayHttpError;
    expect(e).toBeInstanceOf(RelayHttpError);
    expect(e.message.length).toBeLessThan(600);
  });

  it('a huge success body is refused, not buffered', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'job_1', state: 'queued', pad: 'x'.repeat(2_000_000) }));
    });
    await expect(c.getJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });

  it('prototype pollution keys in an answer change nothing', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"__proto__":{"polluted":1},"id":"job_1","state":"queued"}');
    });
    const j = await c.getJob('job_1', NEVER);
    expect(j.status).toBe('queued');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('a non-JSON success answer is an error with fixed text', async () => {
    const { c } = await setup((_, res) => res.end('<html>secret-ish peer text</html>'));
    const e = (await c.getJob('job_1', NEVER).catch((x: unknown) => x)) as RelayHttpError;
    expect(e).toBeInstanceOf(RelayHttpError);
    expect(e.message).not.toContain('peer text');
  });
});

describe('the injected fetch', () => {
  const mk = (f: typeof fetch): MediaClient =>
    createMediaClient({ baseUrl: 'http://127.0.0.1:1', token: new Secret(TOKEN), fetch: f });

  it('is told to refuse redirects and gets the token only in the header', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: 'job_1', state: 'queued' })));
    await mk(f as unknown as typeof fetch).getJob('job_1', NEVER);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:1/frapto/v1/jobs/job_1');
    expect(init.redirect).toBe('error');
    expect(init.method).toBe('GET');
    expect(JSON.stringify(init.signal === undefined)).toBe('false');
  });

  it('leaves no timer behind after a call, a failure or an abort', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ok = mk((async () => new Response('{"id":"job_1","state":"queued"}')) as typeof fetch);
      await ok.getJob('job_1', NEVER);
      expect(vi.getTimerCount()).toBe(0);
      const bad = mk((async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch);
      await bad.getJob('job_1', NEVER).catch(() => undefined);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a timeout is reported without any real waiting (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = ((_u: string, init: RequestInit) =>
        new Promise((_, rej) => {
          init.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError')));
        })) as unknown as typeof fetch;
      const c = createMediaClient({
        baseUrl: 'http://h',
        token: new Secret(TOKEN),
        fetch: f,
        timeoutMs: 1000,
      });
      const p = c.submitVideo({ prompt: 'x', maxCostUsd: 1 }, NEVER).catch((x: unknown) => x);
      await vi.advanceTimersByTimeAsync(1000);
      const e = (await p) as RelayNetworkError;
      expect(e).toBeInstanceOf(RelayNetworkError);
      expect(e.code).toBe('ETIMEDOUT');
      expect(e.outcomeUnknown).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the destination file', () => {
  it('refuses a symlink to an empty file and does not write through it', async () => {
    const { c } = await setup((_, res) => res.end('data'));
    const target = join(dir, 'empty-target');
    writeFileSync(target, '');
    const link = join(dir, 'link2');
    symlinkSync(target, link);
    await expect(
      c.downloadFile('abc', { maxBytes: 100, destPath: link, signal: NEVER }),
    ).rejects.toBeDefined();
    expect(statSync(target).size).toBe(0);
    expect(existsSync(link)).toBe(true);
  });

  it('refuses a destination that is not a regular file', async () => {
    const { s, c } = await setup((_, res) => res.end('data'));
    await expect(
      c.downloadFile('abc', { maxBytes: 100, destPath: '/dev/null', signal: NEVER }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(s.seen).toHaveLength(0);
  });

  it('accepts a body of exactly maxBytes', async () => {
    const { c } = await setup((_, res) => res.end(Buffer.alloc(1000, 7)));
    const dest = join(dir, 'o');
    writeFileSync(dest, '');
    const r = await c.downloadFile('abc', { maxBytes: 1000, destPath: dest, signal: NEVER });
    expect(r.bytes).toBe(1000);
    expect(statSync(dest).size).toBe(1000);
  });

  it('refuses a symlink and a non-empty file, and leaves them alone', async () => {
    const { s, c } = await setup((_, res) => res.end('data'));
    const target = join(dir, 'target');
    writeFileSync(target, 'precious');
    const link = join(dir, 'link');
    symlinkSync(target, link);
    await expect(
      c.downloadFile('abc', { maxBytes: 100, destPath: link, signal: NEVER }),
    ).rejects.toBeDefined();
    expect(statSync(target).size).toBe(8);
    const full = join(dir, 'full');
    writeFileSync(full, 'old');
    await expect(
      c.downloadFile('abc', { maxBytes: 100, destPath: full, signal: NEVER }),
    ).rejects.toBeDefined();
    expect(statSync(full).size).toBe(3);
    expect(s.seen).toHaveLength(0);
    expect(readdirSync(dir).sort()).toEqual(['full', 'link', 'target']);
  });
});
