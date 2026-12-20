// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { AdminApiError, NetworkError } from './errors';
import { createHttp } from './http';
import { BASE, TOKEN, fakeFetch, json, stubSource } from './testkit';

describe('http', () => {
  it('sends the token only in the Authorization header', async () => {
    const { fetch, calls } = fakeFetch([json(200, { ok: true })]);
    const http = createHttp(stubSource(), { fetch });
    await http.request('POST', '/admin/v1/routes', { query: { a: 1 }, body: { name: 'x' } });
    const c = calls[0]!;
    expect(c.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(c.url).toBe(`${BASE}/admin/v1/routes?a=1`);
    expect(c.url).not.toContain(TOKEN);
    expect(c.body).not.toContain(TOKEN);
    expect(
      Object.entries(c.headers).filter(([k, v]) => k !== 'authorization' && v.includes(TOKEN)),
    ).toEqual([]);
  });

  it('never puts the token in thrown errors', async () => {
    const cases = [
      json(500, { error: { type: 'internal', message: 'boom' } }),
      new Response('<html>nope</html>', { status: 502 }),
    ];
    for (const res of cases) {
      const { fetch } = fakeFetch([res]);
      const err = await createHttp(stubSource(), { fetch })
        .request('GET', '/admin/v1/keys')
        .catch((e: unknown) => e as Error);
      expect(err).toBeInstanceOf(AdminApiError);
      const e = err as Error;
      expect(`${e.message}${e.stack}${JSON.stringify(e)}`).not.toContain(TOKEN);
    }
    const failing = (() =>
      Promise.reject(new TypeError(`fetch failed ${BASE}/x?token=${TOKEN}`))) as typeof fetch;
    const err = (await createHttp(stubSource(), { fetch: failing })
      .request('GET', '/admin/v1/keys', { query: { q: 'secretish' } })
      .catch((e: unknown) => e)) as NetworkError;
    expect(
      `${err.message}${err.stack}${JSON.stringify(err)}${JSON.stringify(err.cause)}`,
    ).not.toContain(TOKEN);
  });

  it('retries once after refresh on 401', async () => {
    const src = stubSource(['old', 'new']);
    const { fetch, calls } = fakeFetch([
      json(401, { error: { type: 'unauthorized' } }),
      json(200, { ok: 1 }),
    ]);
    const r = await createHttp(src, { fetch }).request('GET', '/admin/v1/keys');
    expect(r.data).toEqual({ ok: 1 });
    expect(src.refreshes).toBe(1);
    expect(calls.map((c) => c.headers['authorization'])).toEqual(['Bearer old', 'Bearer new']);
  });

  it('does not retry twice', async () => {
    const src = stubSource(['a', 'b', 'c']);
    const { fetch, calls } = fakeFetch([
      json(401, { error: { type: 'unauthorized', message: 'no' } }),
    ]);
    const err = await createHttp(src, { fetch })
      .request('GET', '/admin/v1/keys')
      .catch((e: unknown) => e as AdminApiError);
    expect(err).toBeInstanceOf(AdminApiError);
    expect((err as AdminApiError).status).toBe(401);
    expect(calls).toHaveLength(2);
    expect(src.refreshes).toBe(1);
  });

  it('maps problem+json style errors to AdminApiError with problems', async () => {
    const { fetch } = fakeFetch([
      json(
        422,
        {
          error: {
            type: 'invalid_config',
            message: 'bad',
            problems: [{ path: 'providers[0].keys[0]', message: 'not a reference' }, { nope: 1 }],
          },
        },
        { ETag: '"abc"' },
      ),
    ]);
    const err = (await createHttp(stubSource(), { fetch })
      .request('PUT', '/admin/v1/config')
      .catch((e: unknown) => e)) as AdminApiError;
    expect(err.status).toBe(422);
    expect(err.type).toBe('invalid_config');
    expect(err.message).toBe('bad');
    expect(err.problems).toEqual([{ path: 'providers[0].keys[0]', message: 'not a reference' }]);
    expect(err.etag).toBe('"abc"');
    expect(err.isPreconditionFailed).toBe(false);
  });

  it('reads in-use references from both shapes', async () => {
    const a = fakeFetch([
      json(409, { error: { type: 'in_use', message: 'x', routes: ['r'], aliases: ['a'] } }),
    ]);
    const e1 = (await createHttp(stubSource(), { fetch: a.fetch })
      .request('DELETE', '/p')
      .catch((e: unknown) => e)) as AdminApiError;
    expect(e1.references).toEqual({ routes: ['r'], aliases: ['a'] });
    const b = fakeFetch([
      json(409, {
        error: { type: 'in_use', message: 'x', references: { defaults: ['chat'], aliases: [] } },
      }),
    ]);
    const e2 = (await createHttp(stubSource(), { fetch: b.fetch })
      .request('DELETE', '/p')
      .catch((e: unknown) => e)) as AdminApiError;
    expect(e2.references).toEqual({ defaults: ['chat'], aliases: [] });
  });

  it('wraps fetch failure as NetworkError without URL query', async () => {
    const failing = (() =>
      Promise.reject(
        new TypeError('connect ECONNREFUSED http://127.0.0.1:1/?x=SECRETQ'),
      )) as typeof fetch;
    const err = (await createHttp(stubSource(), { fetch: failing })
      .request('GET', '/admin/v1/logs', { query: { route: 'SECRETQ' } })
      .catch((e: unknown) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).not.toContain('SECRETQ');
    expect(err.message).not.toContain('?');
    expect(JSON.stringify(err.cause)).not.toContain('SECRETQ');
  });

  it('times out', async () => {
    vi.useFakeTimers();
    try {
      const hang = (() => new Promise<Response>(() => undefined)) as typeof fetch;
      const p = createHttp(stubSource(), { fetch: hang, timeoutMs: 1000 })
        .request('GET', '/admin/v1/keys')
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1001);
      const err = await p;
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as Error).message).toMatch(/timed out/);
    } finally {
      vi.useRealTimers();
    }
  });
});
