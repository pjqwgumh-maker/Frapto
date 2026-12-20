// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { problemsByTarget, rebaseDraft, saveRoute } from './saveRoute';

const route = {
  name: 'main',
  category: 'chat' as const,
  strategy: 'priority' as const,
  targets: [{ model: 'a/1' }],
};
const apiErr = (
  status: number,
  type: string,
  extra: Partial<ConstructorParameters<typeof AdminApiError>[0]> = {},
) => new AdminApiError({ status, type, message: `${type} message`, ...extra });

describe('saveRoute', () => {
  it('passes the ETag it was given as the third argument', async () => {
    const putRoute = vi.fn(async () => ({ route, etag: '"n"', warnings: [] }));
    const r = await saveRoute({ putRoute }, 'main', route, '"loaded"');
    expect(putRoute).toHaveBeenCalledWith('main', route, '"loaded"');
    expect(r).toEqual({ kind: 'saved', route, etag: '"n"', warnings: [] });
  });
  it('maps 412 to conflict', async () => {
    const r = await saveRoute(
      { putRoute: async () => Promise.reject(apiErr(412, 'precondition_failed')) },
      'main',
      route,
      '"x"',
    );
    expect(r.kind).toBe('conflict');
  });
  it('maps 404 (the route is gone) to conflict, never to a silent failure', async () => {
    const r = await saveRoute(
      { putRoute: async () => Promise.reject(apiErr(404, 'not_found')) },
      'main',
      route,
      '"x"',
    );
    expect(r.kind).toBe('conflict');
  });
  it('maps 422 to invalid with the problems', async () => {
    const problems = [{ path: 'routes[0].targets[0]', message: 'unknown provider "a"' }];
    const r = await saveRoute(
      { putRoute: async () => Promise.reject(apiErr(422, 'invalid_config', { problems })) },
      'main',
      route,
      '"x"',
    );
    expect(r).toMatchObject({ kind: 'invalid', problems });
  });
  it('maps network failure and 504 to unknown outcome', async () => {
    expect(
      (
        await saveRoute(
          { putRoute: async () => Promise.reject(new NetworkError('down')) },
          'm',
          route,
          '"x"',
        )
      ).kind,
    ).toBe('unknown');
    expect(
      (
        await saveRoute(
          { putRoute: async () => Promise.reject(apiErr(504, 'timeout')) },
          'm',
          route,
          '"x"',
        )
      ).kind,
    ).toBe('unknown');
  });
  it('keeps any other API error for display', async () => {
    const e = apiErr(500, 'internal');
    const r = await saveRoute({ putRoute: async () => Promise.reject(e) }, 'm', route, '"x"');
    expect(r).toEqual({ kind: 'error', error: e });
  });
});

describe('problemsByTarget', () => {
  const problems = [
    { path: 'routes[1].targets[2]', message: 'unknown provider "x"' },
    { path: 'routes[1].targets[2].model', message: 'must be provider/model' },
    { path: 'routes[0].targets[0]', message: 'other route' },
    { path: 'defaults.chat', message: 'unknown route' },
    { message: 'no path' },
  ];
  it('files the route own target problems by index and the rest as general', () => {
    const r = problemsByTarget(problems, 1);
    expect(r.byIndex.get(2)).toEqual(['unknown provider "x"', 'must be provider/model']);
    expect(r.general).toEqual(['other route', 'unknown route', 'no path']);
  });
});

describe('rebaseDraft', () => {
  it('takes fields the user did not edit from the latest version', () => {
    const base = [{ model: 'a/1' }, { model: 'b/2' }];
    const theirs = [{ model: 'a/1', max_daily_usd: 5 }, { model: 'b/2' }, { model: 'c/3' }];
    const draft = [{ model: 'b/2' }, { model: 'a/1' }, { model: 'z/9' }];
    expect(rebaseDraft(draft, base, theirs)).toEqual([
      { model: 'b/2' },
      { model: 'a/1', max_daily_usd: 5 },
      { model: 'z/9' },
    ]);
  });
  it('keeps the draft target when the latest no longer has it', () => {
    expect(
      rebaseDraft([{ model: 'a/1', max_daily_usd: 1 }], [{ model: 'a/1', max_daily_usd: 1 }], []),
    ).toEqual([{ model: 'a/1', max_daily_usd: 1 }]);
  });
});
