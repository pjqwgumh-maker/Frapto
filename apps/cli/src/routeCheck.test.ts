// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { relayListsRoute } from './routeCheck.ts';

const token = { reveal: () => 'frl_secret-token-for-this-test', toString: () => '[redacted]' };
const conn = (baseUrl: string) => ({ baseUrl, token }) as never;

const listOf = (ids: string[]): string =>
  JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) });
const reply = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'content-type': 'application/json' } });

interface Seen {
  url: string;
  init: RequestInit | undefined;
}
const answering = (res: () => Response | Promise<Response>, seen: Seen[] = []): typeof fetch =>
  ((u: Parameters<typeof fetch>[0], init?: RequestInit) => {
    seen.push({ url: String(u), init });
    return Promise.resolve(res());
  }) as typeof fetch;

afterEach(() => vi.useRealTimers());

describe('relayListsRoute: the request', () => {
  it.each([
    ['http://127.0.0.1:4141', 'http://127.0.0.1:4141/v1/models'],
    ['http://127.0.0.1:4141/', 'http://127.0.0.1:4141/v1/models'],
    ['https://relay.example.com/sub', 'https://relay.example.com/sub/v1/models'],
    ['https://relay.example.com/sub/', 'https://relay.example.com/sub/v1/models'],
    ['https://relay.example.com/a/b//', 'https://relay.example.com/a/b/v1/models'],
    // the address never has a query in it (discovery refuses one); if it did, it is not forwarded
    ['https://relay.example.com/sub?x=1#frag', 'https://relay.example.com/sub/v1/models'],
  ])('%s asks %s, as chat and discovery do (the path prefix is kept)', async (base, want) => {
    const seen: Seen[] = [];
    await relayListsRoute(
      conn(base),
      'main',
      answering(() => reply(listOf(['main'])), seen),
    );
    expect(seen.map((s) => s.url)).toEqual([want]);
  });

  it('sends the token as a bearer header, GET, and never follows a redirect', async () => {
    const seen: Seen[] = [];
    await relayListsRoute(
      conn('http://127.0.0.1:4141'),
      'main',
      answering(() => reply(listOf(['main'])), seen),
    );
    const init = seen[0]!.init!;
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer frl_secret-token-for-this-test',
    );
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('relayListsRoute: the answer', () => {
  const ask = (route: string, ids: string[]): Promise<boolean | undefined> =>
    relayListsRoute(
      conn('http://127.0.0.1:1'),
      route,
      answering(() => reply(listOf(ids))),
    );

  it('listed, not listed', async () => {
    expect(await ask('cheap', ['cheap'])).toBe(true);
    expect(await ask('cheap', ['other'])).toBe(false);
    expect(await ask('fake/small', ['fake/small'])).toBe(true);
  });

  it('the route: prefix is the same route, from either side', async () => {
    expect(await ask('route:cheap', ['cheap'])).toBe(true);
    expect(await ask('cheap', ['route:cheap'])).toBe(true);
    expect(await ask('route:cheap', ['route:cheap'])).toBe(true);
    expect(await ask('route:cheap', ['other'])).toBe(false);
  });

  it('a status other than 200 is "cannot tell", even when the body would have listed the route', async () => {
    for (const status of [201, 204, 301, 401, 404, 500]) {
      const r = await relayListsRoute(
        conn('http://127.0.0.1:1'),
        'cheap',
        answering(() => reply(listOf(['cheap']), status)),
      );
      expect(r, String(status)).toBeUndefined();
    }
  });

  it('a body that is not a model list is "cannot tell"', async () => {
    for (const body of ['not json', 'null', '{}', '{"data":"x"}', '[]']) {
      const r = await relayListsRoute(
        conn('http://127.0.0.1:1'),
        'cheap',
        answering(() => reply(body)),
      );
      expect(r, body).toBeUndefined();
    }
  });

  const padded = (bytes: number): string => {
    const head = '{"data":[{"id":"cheap"}],"pad":"';
    const tail = '"}';
    return head + 'x'.repeat(bytes - head.length - tail.length) + tail;
  };
  const streamed = (text: string): Response => {
    const chunk = Buffer.from(text);
    let at = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= chunk.length) return c.close();
          c.enqueue(chunk.subarray(at, at + 16 * 1024));
          at += 16 * 1024;
        },
      }),
      { status: 200 },
    );
  };

  it('a list of up to 512 KiB is read; one byte more is not a model list', async () => {
    const ok = await relayListsRoute(
      conn('http://127.0.0.1:1'),
      'cheap',
      answering(() => streamed(padded(512 * 1024))),
    );
    expect(ok).toBe(true);
    const tooBig = await relayListsRoute(
      conn('http://127.0.0.1:1'),
      'cheap',
      answering(() => streamed(padded(512 * 1024 + 1))),
    );
    expect(tooBig).toBeUndefined();
  });

  it('a relay that does not answer is given up on after 3 seconds, and the request is aborted', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hanging = ((_u: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_res, rej) => {
        signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
    }) as typeof fetch;
    let settled: boolean | undefined | 'pending' = 'pending';
    const p = relayListsRoute(conn('http://127.0.0.1:1'), 'cheap', hanging).then((r) => {
      settled = r;
      return r;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe('pending');
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await p).toBeUndefined();
  });

  it('a fetch that throws is "cannot tell", with nothing leaked', async () => {
    const r = await relayListsRoute(conn('http://127.0.0.1:1'), 'cheap', (() =>
      Promise.reject(new Error('Bearer frl_secret-token-for-this-test'))) as typeof fetch);
    expect(r).toBeUndefined();
  });
});
