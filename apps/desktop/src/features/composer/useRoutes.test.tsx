// SPDX-License-Identifier: Apache-2.0
import { act, renderHook, waitFor } from '@testing-library/react';
import type { AdminClient } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from './testkit';
import { MAX_ROUTES, parseRoutes, useRoutes } from './useRoutes';

type Lister = Pick<AdminClient, 'listRoutes'>;
const listerOf = (body: unknown): Lister => ({
  listRoutes: vi.fn(() => Promise.resolve(body as never)),
});
/** What a real GET /admin/v1/routes sends for a chat route: no `category` (the file is shown as written). */
const real = (...names: string[]) => ({
  routes: names.map((name) => ({ name, targets: [{ model: 'p/m' }] })),
  etag: 'e',
});

describe('parseRoutes: the relay is untrusted', () => {
  it('keeps a route that has no category (the real response omits it)', () => {
    expect(parseRoutes(real('fast', 'smart'))).toEqual(['fast', 'smart']);
  });

  it('keeps category chat, and leaves image, video and search routes out', () => {
    expect(
      parseRoutes({
        routes: [
          { name: 'a', category: 'chat' },
          { name: 'b', category: 'image' },
          { name: 'c', category: 'video' },
          { name: 'd', category: 'search' },
          { name: 'e' },
        ],
      }),
    ).toEqual(['a', 'e']);
  });

  it('a category that is not a known word is not a chat route', () => {
    expect(
      parseRoutes({
        routes: [
          { name: 'a', category: { x: 1 } },
          { name: 'b', category: 7 },
        ],
      }),
    ).toEqual([]);
  });

  it('drops names that do not have the plan form, so nothing odd reaches the screen', () => {
    const bad = [
      '<img src=x onerror=alert(1)>',
      'has space',
      'new\nline',
      '',
      'x'.repeat(81),
      'ドラゴン',
      '\u202eevil',
      'a;b',
    ];
    expect(parseRoutes({ routes: [...bad.map((name) => ({ name })), { name: 'ok' }] })).toEqual([
      'ok',
    ]);
  });

  it('a name is offered only if route:<name> is itself a well-formed name (at most 80), so the choice can be stored', () => {
    expect(parseRoutes({ routes: [{ name: 'x'.repeat(74) }] })).toEqual(['x'.repeat(74)]);
    expect(parseRoutes({ routes: [{ name: 'x'.repeat(75) }, { name: 'x'.repeat(80) }] })).toEqual(
      [],
    );
  });

  it('drops a name that is not a string, and entries that are not objects', () => {
    expect(
      parseRoutes({
        routes: [{ name: 5 }, { name: null }, null, 'fast', 7, [], { name: ['a'] }, { name: 'ok' }],
      }),
    ).toEqual(['ok']);
  });

  it('reads own data properties only: a getter or a prototype value is never run or used', () => {
    const getter = {};
    Object.defineProperty(getter, 'name', {
      get() {
        throw new Error('ran');
      },
      enumerable: true,
    });
    const inherited = Object.create({ name: 'inherited' }) as object;
    expect(parseRoutes({ routes: [getter, inherited, { name: 'ok' }] })).toEqual(['ok']);
    const viaProto = Object.create({ routes: [{ name: 'x' }] }) as object;
    expect(parseRoutes(viaProto)).toBeUndefined();
  });

  it('a body that is not { routes: [...] } is a failure (undefined), not an empty list', () => {
    expect(parseRoutes(undefined)).toBeUndefined();
    expect(parseRoutes(null)).toBeUndefined();
    expect(parseRoutes('x')).toBeUndefined();
    expect(parseRoutes({})).toBeUndefined();
    expect(parseRoutes({ routes: 'fast' })).toBeUndefined();
    expect(parseRoutes({ routes: { length: 1, 0: { name: 'x' } } })).toBeUndefined();
    expect(parseRoutes({ routes: [] })).toEqual([]);
  });

  it('removes duplicates, keeps the order, and keeps at most MAX_ROUTES', () => {
    expect(parseRoutes(real('a', 'b', 'a', 'c', 'b'))).toEqual(['a', 'b', 'c']);
    const many = real(...Array.from({ length: MAX_ROUTES + 50 }, (_, i) => `r${i}`));
    expect(parseRoutes(many)).toHaveLength(MAX_ROUTES);
  });
});

describe('useRoutes', () => {
  it('is loading, then ready with the routes', async () => {
    const d = deferred<unknown>();
    const client: Lister = { listRoutes: vi.fn(() => d.promise as never) };
    const { result } = renderHook(() => useRoutes(client));
    expect(result.current).toMatchObject({ routes: [], status: 'loading' });
    await act(async () => d.resolve(real('fast')));
    expect(result.current).toMatchObject({ routes: ['fast'], status: 'ready' });
  });

  it('without a client it waits (loading) and asks nothing', () => {
    const { result } = renderHook(() => useRoutes(null));
    expect(result.current).toMatchObject({ routes: [], status: 'loading' });
  });

  it('a rejected call is "failed" with no routes; the error text is not kept', async () => {
    const client: Lister = {
      listRoutes: vi.fn(() => Promise.reject(new Error('secret-token-xyz'))),
    };
    const { result } = renderHook(() => useRoutes(client));
    await waitFor(() => expect(result.current.status).toBe('failed'));
    expect(result.current.routes).toEqual([]);
    expect(JSON.stringify(result.current)).not.toContain('secret-token-xyz');
  });

  it('a body of the wrong shape is "failed", not "ready with nothing"', async () => {
    const { result } = renderHook(() => useRoutes(listerOf({ nope: true })));
    await waitFor(() => expect(result.current.status).toBe('failed'));
  });

  it('ready with an empty list is a real answer: no routes configured', async () => {
    const { result } = renderHook(() => useRoutes(listerOf({ routes: [] })));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.routes).toEqual([]);
  });

  it('passes an AbortSignal, and aborts it when the screen goes away; a late answer is ignored', async () => {
    const d = deferred<unknown>();
    let signal: AbortSignal | undefined;
    const client: Lister = {
      listRoutes: vi.fn((o) => {
        signal = o?.signal;
        return d.promise as never;
      }),
    };
    const { result, unmount } = renderHook(() => useRoutes(client));
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => d.resolve(real('late')));
    expect(result.current.routes).toEqual([]);
  });

  it('a new client is a new read, and the answer of the old one cannot land after it', async () => {
    const first = deferred<unknown>();
    const a: Lister = { listRoutes: vi.fn(() => first.promise as never) };
    const b = listerOf(real('b-route'));
    const { result, rerender } = renderHook(({ c }) => useRoutes(c), {
      initialProps: { c: a as Lister },
    });
    rerender({ c: b });
    await waitFor(() => expect(result.current.routes).toEqual(['b-route']));
    await act(async () => first.resolve(real('a-route')));
    expect(result.current.routes).toEqual(['b-route']);
  });

  it('reload() reads again and keeps what was shown while it does', async () => {
    const second = deferred<unknown>();
    const list = vi
      .fn<Lister['listRoutes']>()
      .mockResolvedValueOnce(real('one') as never)
      .mockImplementationOnce(() => second.promise as never);
    const client: Lister = { listRoutes: list };
    const { result } = renderHook(() => useRoutes(client));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => result.current.reload());
    expect(result.current.routes).toEqual(['one']);
    await act(async () => second.resolve(real('one', 'two')));
    expect(result.current.routes).toEqual(['one', 'two']);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('does not write anything to storage', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const { result } = renderHook(() => useRoutes(listerOf(real('fast'))));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });
});
