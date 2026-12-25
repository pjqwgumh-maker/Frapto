// SPDX-License-Identifier: Apache-2.0
import { act, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { apiError, mkRoute, renderRoutes, stubLayout } from './testkit';
import { useRouteEditor } from './useRouteEditor';

type Editor = ReturnType<typeof useRouteEditor>;

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => restore());

const routes = () => [mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['d/4'])];

function setup(over: Parameters<typeof renderRoutes>[1] = {}) {
  const cur: { ed: Editor } = { ed: undefined as unknown as Editor };
  function Probe() {
    cur.ed = useRouteEditor('main');
    return null;
  }
  const h = renderRoutes(<Probe />, { routes: routes(), ...over });
  return { h, cur };
}
const ids = (ed: Editor) => ed.state.draft.map((t) => t.model);

describe('useRouteEditor', () => {
  it('starts clean from the loaded route and ETag', async () => {
    const { cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    expect(ids(cur.ed)).toEqual(['a/1', 'b/2', 'c/3']);
    expect(cur.ed.state.dirty).toBe(false);
    expect(cur.ed.state.status).toBe('idle');
  });

  it('move, add and remove make the draft dirty; discard restores the base', async () => {
    const { cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    expect(ids(cur.ed)).toEqual(['b/2', 'c/3', 'a/1']);
    expect(cur.ed.state.dirty).toBe(true);
    act(() => cur.ed.add({ model: 'z/9' }));
    act(() => cur.ed.remove(0));
    expect(ids(cur.ed)).toEqual(['c/3', 'a/1', 'z/9']);
    act(() => cur.ed.discard());
    expect(ids(cur.ed)).toEqual(['a/1', 'b/2', 'c/3']);
    expect(cur.ed.state.dirty).toBe(false);
  });

  it('moving back to the original order is not dirty', async () => {
    const { cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    act(() => cur.ed.move(1, 0));
    expect(cur.ed.state.dirty).toBe(false);
  });

  it('save is a no-op when not dirty', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('saved');
    expect(h.client.putRoute).not.toHaveBeenCalled();
  });

  it('sends If-Match with the ETag it loaded', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    await act(async () => {
      await cur.ed.save();
    });
    expect(h.client.putRoute).toHaveBeenCalledTimes(1);
    const [name, body, etag] = h.client.putRoute.mock.calls[0]!;
    expect(name).toBe('main');
    expect(etag).toBe('"c1"');
    expect(body).toMatchObject({ name: 'main', category: 'chat', strategy: 'priority' });
    expect((body as { targets: unknown[] }).targets).toEqual([
      { model: 'b/2' },
      { model: 'a/1' },
      { model: 'c/3' },
    ]);
  });

  it('after a save the base is the answer and the new ETag, draft clean', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    await act(async () => {
      expect(await cur.ed.save()).toBe('saved');
    });
    expect(cur.ed.state.dirty).toBe(false);
    expect(cur.ed.state.baseEtag).toBe(h.server.etag);
    expect(cur.ed.state.base.targets.map((t) => t.model)).toEqual(['b/2', 'a/1', 'c/3']);
    expect(cur.ed.state.status).toBe('idle');
  });

  it('412 -> conflict state and nothing is overwritten', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    // Someone else reorders first.
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('conflict');
    expect(cur.ed.state.status).toBe('conflict');
    expect(h.server.writes).toHaveLength(0);
    expect(h.server.routes[0]!.targets.map((t) => t.model)).toEqual(['c/3', 'b/2', 'a/1']);
    expect(ids(cur.ed)).toEqual(['b/2', 'c/3', 'a/1']);
    expect(cur.ed.conflict?.theirs?.targets.map((t) => t.model)).toEqual(['c/3', 'b/2', 'a/1']);
    expect(cur.ed.state.dirty).toBe(true);
  });

  it('resolveKeepMine refetches, rebases the draft on the latest and PUTs with the new ETag', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    h.server.change([
      mkRoute('main', ['a/1', 'b/2', 'c/3'], { strategy: 'priority' }),
      mkRoute('fast', ['d/4', 'e/5']),
    ]);
    await act(async () => {
      await cur.ed.save();
    });
    const fresh = h.server.etag;
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(h.client.putRoute).toHaveBeenCalledTimes(2);
    expect(h.client.putRoute.mock.calls[1]![2]).toBe(fresh);
    expect(h.server.writes).toHaveLength(1);
    expect(h.server.writes[0]!.route.targets.map((t) => t.model)).toEqual(['b/2', 'c/3', 'a/1']);
    expect(cur.ed.state.status).toBe('idle');
    expect(cur.ed.state.dirty).toBe(false);
    expect(cur.ed.conflict).toBeNull();
  });

  it('keep mine: resolving is true and the status stays conflict while the PUT is in flight', async () => {
    const { h: srv, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    srv.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await act(async () => {
      await cur.ed.save();
    });
    const real = srv.client.putRoute.getMockImplementation() as (
      ...a: unknown[]
    ) => Promise<unknown>;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    srv.client.putRoute.mockImplementationOnce(async (...a: unknown[]) => {
      await gate;
      return real(...a);
    });
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = cur.ed.resolveKeepMine();
    });
    await waitFor(() => expect(srv.client.putRoute).toHaveBeenCalledTimes(2));
    expect(cur.ed.resolving).toBe(true);
    expect(cur.ed.state.status).toBe('conflict');
    await act(async () => {
      release();
      await done;
    });
    expect(cur.ed.resolving).toBe(false);
    expect(cur.ed.state.status).toBe('idle');
  });

  it('resolveTakeTheirs discards the draft', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await act(async () => {
      await cur.ed.save();
    });
    await act(async () => {
      cur.ed.resolveTakeTheirs();
    });
    await waitFor(() => expect(ids(cur.ed)).toEqual(['c/3', 'b/2', 'a/1']));
    expect(cur.ed.state.dirty).toBe(false);
    expect(cur.ed.state.status).toBe('idle');
    expect(cur.ed.state.baseEtag).toBe(h.server.etag);
    expect(h.server.writes).toHaveLength(0);
  });

  it('a second 412 during keep-mine returns to conflict, no loop', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 2));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1'])]);
    await act(async () => {
      await cur.ed.save();
    });
    // A third party writes again between the refetch and the PUT.
    h.client.getRoute.mockImplementationOnce(async (name: string) => {
      const r = { route: structuredClone(h.server.routes[0]!), etag: h.server.etag, warnings: [] };
      h.server.change([mkRoute('main', ['b/2', 'a/1', 'c/3'])]);
      return { ...r, route: { ...r.route, name } };
    });
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(cur.ed.state.status).toBe('conflict');
    expect(h.client.putRoute).toHaveBeenCalledTimes(2);
    expect(h.server.writes).toHaveLength(0);
    expect(cur.ed.state.dirty).toBe(true);
    expect(cur.ed.conflict?.theirs?.targets.map((t) => t.model)).toEqual(['b/2', 'a/1', 'c/3']);
  });

  it('422 problems map to targets by index', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.add({ model: 'nope/x' }));
    h.client.putRoute.mockRejectedValueOnce(
      apiError(422, 'invalid_config', {
        problems: [
          { path: 'routes[0].targets[3]', message: 'unknown provider "nope"' },
          { path: 'defaults.chat', message: 'unknown route' },
        ],
      }),
    );
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('error');
    expect(cur.ed.state.status).toBe('error');
    expect(cur.ed.problems.byIndex.get(3)).toEqual(['unknown provider "nope"']);
    expect(cur.ed.problems.general).toEqual(['unknown route']);
    // Editing again clears the stale problems.
    act(() => cur.ed.remove(3));
    expect(cur.ed.problems.byIndex.size).toBe(0);
    expect(cur.ed.state.status).toBe('idle');
  });

  it('a lost answer is an unknown outcome: it looks again and never claims success', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    h.client.putRoute.mockRejectedValueOnce(apiError(504, 'timeout'));
    await act(async () => {
      expect(await cur.ed.save()).toBe('error');
    });
    expect(cur.ed.unknownOutcome).toBe(true);
    expect(cur.ed.state.dirty).toBe(true);
    expect(h.client.getRoute).toHaveBeenCalled();
  });

  it('a lost answer after the write landed settles as saved', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    h.client.putRoute.mockImplementationOnce(async (name: string, route: never) => {
      h.server.change(h.server.routes.map((r) => (r.name === name ? (route as typeof r) : r)));
      throw apiError(504, 'timeout');
    });
    await act(async () => {
      await cur.ed.save();
    });
    expect(cur.ed.state.dirty).toBe(false);
    expect(cur.ed.unknownOutcome).toBe(false);
    expect(cur.ed.state.baseEtag).toBe(h.server.etag);
  });

  it('concurrent save clicks send one request', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    await act(async () => {
      await Promise.all([cur.ed.save(), cur.ed.save(), cur.ed.save()]);
    });
    expect(h.client.putRoute).toHaveBeenCalledTimes(1);
  });

  it('a change by someone else while editing does not move the base under the draft', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1'])]);
    await act(async () => {
      await h.qc.invalidateQueries({ queryKey: ['routes'] });
    });
    expect(cur.ed.state.baseEtag).toBe('"c1"');
    expect(ids(cur.ed)).toEqual(['b/2', 'a/1', 'c/3']);
  });

  it('a clean editor follows the server', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1'])]);
    await act(async () => {
      await h.qc.invalidateQueries({ queryKey: ['routes'] });
    });
    await waitFor(() => expect(ids(cur.ed)).toEqual(['c/3', 'b/2', 'a/1']));
  });

  it('a route deleted behind our back: conflict without a theirs, keep mine impossible', async () => {
    const { h, cur } = setup();
    await waitFor(() => expect(cur.ed.state.baseEtag).toBe('"c1"'));
    act(() => cur.ed.move(0, 1));
    h.server.change([mkRoute('fast', ['d/4'])]);
    h.client.putRoute.mockRejectedValueOnce(apiError(412, 'precondition_failed'));
    await act(async () => {
      await cur.ed.save();
    });
    expect(cur.ed.state.status).toBe('conflict');
    expect(cur.ed.conflict?.theirs).toBeNull();
  });
});
