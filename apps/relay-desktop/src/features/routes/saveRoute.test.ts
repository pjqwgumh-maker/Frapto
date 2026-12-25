// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError } from '@frapto/api-client';
import { describe, expect, it, vi } from 'vitest';
import { problemsByTarget, rebaseAmbiguous, rebaseDraft, saveRoute } from './saveRoute';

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

const T = (m: string, extra: object = {}) => ({ model: m, ...extra });
const ids = (ts: readonly { model?: string }[]) => ts.map((t) => t.model);

describe('rebaseDraft: the user edits applied to the latest version', () => {
  it('takes fields the user did not edit from the latest version', () => {
    const base = [T('a/1'), T('b/2')];
    const theirs = [T('a/1', { max_daily_usd: 5 }), T('b/2')];
    const draft = [T('b/2'), T('a/1')];
    expect(rebaseDraft(draft, base, theirs)).toEqual([T('b/2'), T('a/1', { max_daily_usd: 5 })]);
  });
  it('a target the other side added survives', () => {
    const base = [T('a/1'), T('b/2')];
    const theirs = [T('a/1'), T('b/2'), T('c/3')];
    const draft = [T('b/2'), T('a/1')];
    expect(ids(rebaseDraft(draft, base, theirs))).toEqual(['b/2', 'a/1', 'c/3']);
  });
  it('a target the other side added survives when the user only removed another one', () => {
    const base = [T('a/1'), T('b/2')];
    const theirs = [T('c/3'), T('a/1'), T('b/2')];
    expect(ids(rebaseDraft([T('b/2')], base, theirs))).toEqual(['c/3', 'b/2']);
  });
  it('a target the other side deleted does not come back', () => {
    const base = [T('a/1'), T('b/2'), T('c/3')];
    const theirs = [T('a/1'), T('c/3')];
    const draft = [T('c/3'), T('b/2'), T('a/1')];
    expect(ids(rebaseDraft(draft, base, theirs))).toEqual(['c/3', 'a/1']);
  });
  it('a target the user removed stays removed even though the server still has it', () => {
    const base = [T('a/1'), T('b/2')];
    const theirs = [T('a/1'), T('b/2', { max_daily_usd: 3 })];
    expect(rebaseDraft([T('a/1')], base, theirs)).toEqual([T('a/1')]);
  });
  it('a target the user added is placed after the one it followed', () => {
    const base = [T('a/1'), T('b/2')];
    const theirs = [T('a/1'), T('x/9'), T('b/2')];
    const draft = [T('a/1'), T('z/0'), T('b/2')];
    expect(ids(rebaseDraft(draft, base, theirs))).toEqual(['a/1', 'z/0', 'x/9', 'b/2']);
  });
  it('a target both sides added is not doubled', () => {
    const base = [T('a/1')];
    expect(ids(rebaseDraft([T('a/1'), T('n/1')], base, [T('a/1'), T('n/1')]))).toEqual([
      'a/1',
      'n/1',
    ]);
  });
  it('without a reorder by the user, the order on the server stands', () => {
    const base = [T('a/1'), T('b/2'), T('c/3')];
    const theirs = [T('c/3'), T('a/1'), T('b/2')];
    expect(ids(rebaseDraft([T('a/1'), T('c/3')], base, theirs))).toEqual(['c/3', 'a/1']);
  });
  it('a reorder by the user is laid over the slots the server order leaves', () => {
    const base = [T('a/1'), T('b/2'), T('c/3')];
    const theirs = [T('a/1'), T('x/9'), T('b/2'), T('c/3')];
    const draft = [T('c/3'), T('b/2'), T('a/1')];
    expect(ids(rebaseDraft(draft, base, theirs))).toEqual(['c/3', 'x/9', 'b/2', 'a/1']);
  });
});

describe('rebaseAmbiguous', () => {
  it('is false when the other side changed nothing that touches the user edits', () => {
    const base = [T('a/1'), T('b/2')];
    expect(rebaseAmbiguous([T('b/2'), T('a/1')], base, [...base])).toBe(false);
  });
  it('is true when the user reordered and the other side added, removed or reordered', () => {
    const base = [T('a/1'), T('b/2')];
    const draft = [T('b/2'), T('a/1')];
    expect(rebaseAmbiguous(draft, base, [...base, T('c/3')])).toBe(true);
    expect(rebaseAmbiguous(draft, base, [T('a/1')])).toBe(true);
    expect(rebaseAmbiguous(draft, base, [T('b/2'), T('a/1')])).toBe(true);
  });
  it('is false when the user only added or removed, whatever the other side did', () => {
    const base = [T('a/1'), T('b/2')];
    expect(rebaseAmbiguous([T('a/1')], base, [T('b/2'), T('a/1'), T('c/3')])).toBe(false);
  });
});
