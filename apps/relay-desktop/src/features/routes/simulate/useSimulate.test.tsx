// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, NetworkError, type Schemas } from '@frapto/api-client';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { EditorStoreProvider, useEditorState } from '../editorStore';
import { MAX_NAME_CHARS } from './plan';
import { REPLAY_MAX_MS, REPLAY_STEP_MS, stepMsFor } from './scheduler';
import { ManualScheduler } from './scheduler.testkit';
import { useSimulate, type SimulateClient } from './useSimulate';

type Res = Schemas['SimulateResponse'];
type Target = Schemas['Target'];

const THREE: Res = {
  route: 'fast',
  attempts: [
    { target: 'a/x', key_name: 'a' },
    { target: 'b/y', key_name: 'b' },
    { target: 'c/z', key_name: 'c', reason: 'circuit_open' },
  ],
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <EditorStoreProvider>{children}</EditorStoreProvider>
);

type Call = (name: string, o?: { signal?: AbortSignal }) => Promise<Res>;
const clientOf = (fn: Call): SimulateClient => ({ simulateRoute: vi.fn(fn) });

interface Props {
  name: string;
  client: SimulateClient | null;
  reduced: boolean;
  basis?: string;
}

function setup(o: { call?: Call; reduced?: boolean; name?: string } = {}) {
  const scheduler = new ManualScheduler();
  const client = clientOf(o.call ?? (() => Promise.resolve(THREE)));
  const view = renderHook(
    (p: Props) => ({
      sim: useSimulate(p.name, {
        client: p.client,
        scheduler,
        reduced: p.reduced,
        ...(p.basis !== undefined ? { basis: p.basis } : {}),
      }),
      ed: useEditorState(),
    }),
    {
      wrapper,
      initialProps: { name: o.name ?? 'fast', client, reduced: o.reduced ?? false } as Props,
    },
  );
  const props = (over: Partial<Props>) => ({ name: 'fast', client, reduced: false, ...over });
  return { scheduler, client, view, props };
}
type Harness = ReturnType<typeof setup>['view'];
const state = (v: Harness) => v.result.current.sim.state;
const run = (v: Harness, model?: string) => act(() => v.result.current.sim.run(model));

/** What a reorder that was not saved yet looks like in the editor's store. */
function editUnsaved(v: Harness, name = 'fast') {
  const base: Target[] = [{ model: 'a/x' }, { model: 'b/y' }];
  act(() => {
    v.result.current.ed[1]((prev) => ({
      ...prev,
      name,
      pin: { route: { name, targets: base }, etag: 'e1' },
      edits: [{ model: 'b/y' }, { model: 'a/x' }],
    }));
  });
}
function clearEdits(v: Harness, name = 'fast') {
  act(() => {
    v.result.current.ed[1]((prev) => ({ ...prev, name, pin: null, edits: null }));
  });
}

describe('useSimulate: the replay', () => {
  it('lights one step per tick and ends in done', async () => {
    const { view, scheduler, client } = setup();
    expect(state(view).kind).toBe('idle');
    await run(view);
    expect(client.simulateRoute).toHaveBeenCalledTimes(1);
    expect(state(view)).toMatchObject({ kind: 'playing', lit: 0 });
    expect(scheduler.pending).toBe(1);
    expect(scheduler.delays).toEqual([REPLAY_STEP_MS]);

    act(() => void scheduler.tick());
    expect(state(view)).toMatchObject({ kind: 'playing', lit: 1 });
    act(() => void scheduler.tick());
    expect(state(view)).toMatchObject({ kind: 'playing', lit: 2 });
    act(() => void scheduler.tick());
    const end = state(view);
    expect(end.kind).toBe('done');
    expect(end.kind === 'done' && end.plan.steps).toHaveLength(3);
    expect(scheduler.pending).toBe(0);
    expect(scheduler.tick()).toBe(false);
  });

  it('is loading while the relay answers, then plays', async () => {
    const d = deferred<Res>();
    const { view } = setup({ call: () => d.promise });
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    expect(state(view).kind).toBe('loading');
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('playing');
  });

  it('cancels timers on rerun and on unmount', async () => {
    const { view, scheduler } = setup();
    await run(view);
    act(() => void scheduler.tick());
    expect(state(view)).toMatchObject({ kind: 'playing', lit: 1 });
    await run(view);
    // the first replay's timer is gone; one new timer belongs to the new replay
    expect(scheduler.pending).toBe(1);
    expect(state(view)).toMatchObject({ kind: 'playing', lit: 0 });
    view.unmount();
    expect(scheduler.pending).toBe(0);
  });

  it('shows done immediately under reduced motion, with no timer', async () => {
    const { view, scheduler } = setup({ reduced: true });
    await run(view);
    expect(state(view).kind).toBe('done');
    expect(scheduler.pending).toBe(0);
  });

  it('stops a running replay at done when reduced motion is turned on', async () => {
    const { view, scheduler, props } = setup();
    await run(view);
    expect(scheduler.pending).toBe(1);
    view.rerender(props({ reduced: true }));
    expect(state(view).kind).toBe('done');
    expect(scheduler.pending).toBe(0);
  });

  it('an empty plan is done at once: nothing to light', async () => {
    const { view, scheduler } = setup({
      call: () => Promise.resolve({ route: 'r', attempts: [] }),
    });
    await run(view);
    const s = state(view);
    expect(s.kind).toBe('done');
    expect(s.kind === 'done' && s.plan.empty).toBe(true);
    expect(scheduler.pending).toBe(0);
  });

  it('reset cancels everything and goes back to idle', async () => {
    const { view, scheduler } = setup();
    await run(view);
    act(() => view.result.current.sim.reset());
    expect(state(view).kind).toBe('idle');
    expect(scheduler.pending).toBe(0);
  });
});

describe('useSimulate: late answers are ignored (generation token)', () => {
  it('an answer to an earlier run does not replace the later one', async () => {
    const first = deferred<Res>();
    const second = deferred<Res>();
    const queue = [first, second];
    const { view } = setup({ call: () => queue.shift()!.promise });
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = view.result.current.sim.run();
    });
    act(() => {
      p2 = view.result.current.sim.run();
    });
    await act(async () => {
      second.resolve({ route: 'r', attempts: [{ target: 'new/m', key_name: 'k' }] });
      await p2;
    });
    await act(async () => {
      first.resolve({ route: 'r', attempts: [{ target: 'old/m', key_name: 'k' }] });
      await p1;
    });
    const s = state(view);
    expect(s.kind).toBe('playing');
    expect(s.kind === 'playing' && s.plan.steps[0]?.target).toBe('new/m');
  });

  it('a failure of an earlier run does not replace the later result', async () => {
    const first = deferred<Res>();
    const second = deferred<Res>();
    const queue = [first, second];
    const { view } = setup({ call: () => queue.shift()!.promise });
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = view.result.current.sim.run();
    });
    act(() => {
      p2 = view.result.current.sim.run();
    });
    await act(async () => {
      second.resolve(THREE);
      await p2;
    });
    await act(async () => {
      first.reject(new NetworkError('x'));
      await p1;
    });
    expect(state(view).kind).toBe('playing');
  });

  it('aborts the request of the run it replaces, and the last one on unmount', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const { view } = setup({
      call: (_n, o) => {
        signals.push(o?.signal);
        return new Promise<Res>(() => undefined);
      },
    });
    act(() => void view.result.current.sim.run());
    act(() => void view.result.current.sim.run());
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    view.unmount();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('an answer after unmount changes nothing and throws nothing', async () => {
    const d = deferred<Res>();
    const { view, scheduler } = setup({ call: () => d.promise });
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    view.unmount();
    d.resolve(THREE);
    await p;
    expect(scheduler.pending).toBe(0);
  });

  it('an answer for a route the user has left is dropped and the state is idle', async () => {
    const d = deferred<Res>();
    const { view, scheduler, props } = setup({ call: () => d.promise });
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    view.rerender(props({ name: 'slow' }));
    expect(state(view).kind).toBe('idle');
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('idle');
    expect(scheduler.pending).toBe(0);
  });

  it('switching route also clears a finished result', async () => {
    const { view, props } = setup();
    await run(view);
    view.rerender(props({ name: 'slow' }));
    expect(state(view).kind).toBe('idle');
  });

  it('an answer that arrives after the connection changed (token rotated) is dropped', async () => {
    const d = deferred<Res>();
    const { view, scheduler, props } = setup({ call: () => d.promise });
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    view.rerender(props({ client: clientOf(() => Promise.resolve(THREE)) }));
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('idle');
    expect(scheduler.pending).toBe(0);
  });
});

describe('useSimulate: a timer that was cancelled but still fires', () => {
  it('does nothing (the generation token, not only the cancel, guards it)', async () => {
    const fns: (() => void)[] = [];
    const leaky = { after: (_ms: number, fn: () => void) => (fns.push(fn), () => undefined) };
    const client = clientOf(() => Promise.resolve(THREE));
    const view = renderHook(
      () => ({ sim: useSimulate('fast', { client, scheduler: leaky, reduced: false }) }),
      { wrapper },
    );
    await act(() => view.result.current.sim.run());
    expect(fns).toHaveLength(1);
    act(() => view.result.current.sim.reset());
    act(() => fns[0]?.());
    expect(view.result.current.sim.state.kind).toBe('idle');
    expect(fns).toHaveLength(1); // and it did not schedule a next step
  });
});

describe('useSimulate: errors are fixed codes, never the relay text', () => {
  const api = (status: number, message: string, type = 'whatever') =>
    new AdminApiError({ status, type, message });

  const cases: [string, () => unknown, string][] = [
    ['404', () => api(404, 'unknown model or route'), 'not_found'],
    ['503', () => api(503, 'the router is not available'), 'unavailable'],
    ['502', () => api(502, 'bad gateway'), 'unreachable'],
    ['504', () => api(504, 'gateway timeout'), 'unreachable'],
    ['network', () => new NetworkError('ECONNRESET 10.0.0.5'), 'unreachable'],
    ['401', () => api(401, 'token rejected'), 'unauthorized'],
    ['403', () => api(403, 'forbidden'), 'unauthorized'],
    ['400', () => api(400, 'cannot resolve route'), 'bad_request'],
    ['500', () => api(500, 'boom'), 'unexpected'],
    ['418', () => api(418, 'teapot'), 'unexpected'],
    ['a plain Error', () => new Error('sk-live-abcdef'), 'unexpected'],
    ['a string', () => 'Bearer sk-live-abcdef', 'unexpected'],
    ['undefined', () => undefined, 'unexpected'],
  ];

  it.each(cases)('%s maps to %s', async (_label, make, expected) => {
    const { view, scheduler } = setup({ call: () => Promise.reject(make()) });
    await run(view);
    const s = state(view);
    expect(s).toEqual({ kind: 'error', type: expected });
    expect(scheduler.pending).toBe(0);
    const text = JSON.stringify(s);
    for (const leak of ['route', 'router', 'token', 'sk-live', 'ECONNRESET', 'teapot', 'boom']) {
      if (leak === 'route' && expected === 'not_found') continue;
      expect(text).not.toContain(leak);
    }
  });

  it('an error type the relay sends is not used either (status decides)', async () => {
    const { view } = setup({
      call: () => Promise.reject(api(404, 'm', '<img src=x onerror=alert(1)>')),
    });
    await run(view);
    expect(JSON.stringify(state(view))).not.toContain('img');
  });

  it('a later run after an error starts clean', async () => {
    let n = 0;
    const { view } = setup({
      call: () => (n++ === 0 ? Promise.reject(api(503, 'x')) : Promise.resolve(THREE)),
    });
    await run(view);
    expect(state(view).kind).toBe('error');
    await run(view);
    expect(state(view).kind).toBe('playing');
  });

  it('an answer that is not the documented shape is an error, not an empty plan', async () => {
    const { view } = setup({ call: () => Promise.resolve({ route: 'r', attempts: 'x' } as never) });
    await run(view);
    expect(state(view)).toEqual({ kind: 'error', type: 'unexpected' });
  });

  it('with no client it says unreachable and calls nothing', async () => {
    const { view, props } = setup();
    view.rerender(props({ client: null }));
    await run(view);
    expect(state(view)).toEqual({ kind: 'error', type: 'unreachable' });
  });
});

describe('useSimulate: input', () => {
  it('asks for the route by name, with a signal and nothing else', async () => {
    const { view, client } = setup({ name: 'my route' });
    await run(view);
    const fn = client.simulateRoute as ReturnType<typeof vi.fn>;
    expect(fn.mock.calls[0]).toHaveLength(2);
    expect(fn.mock.calls[0]?.[0]).toBe('my route');
    expect(Object.keys(fn.mock.calls[0]?.[1] as object)).toEqual(['signal']);
  });

  it('run(model) asks about that model instead of the route name', async () => {
    const { view, client } = setup();
    await run(view, 'openai/gpt-4o-mini');
    expect((client.simulateRoute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      'openai/gpt-4o-mini',
    );
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'm'.repeat(MAX_NAME_CHARS + 1)],
    ['newline', 'a\nb'],
    ['control', 'a\u0000b'],
    ['escape', 'a\u001bb'],
    ['bidi', 'a\u202Eb'],
    ['not a string', 5 as unknown as string],
  ])('refuses a %s model without calling the relay', async (_l, bad) => {
    const { view, client } = setup();
    await run(view, bad);
    expect(state(view)).toEqual({ kind: 'error', type: 'invalid_input' });
    expect(client.simulateRoute).not.toHaveBeenCalled();
  });

  it('accepts a model written with a slash and dots and dashes', async () => {
    const { view, client } = setup();
    await run(view, 'openai/gpt-4o-mini.v2_x-1');
    expect(client.simulateRoute).toHaveBeenCalledTimes(1);
  });

  it('refuses an invalid route name too', async () => {
    const { view, client } = setup({ name: '' });
    await run(view);
    expect(state(view)).toEqual({ kind: 'error', type: 'invalid_input' });
    expect(client.simulateRoute).not.toHaveBeenCalled();
  });
});

describe('useSimulate: unsaved reorder', () => {
  it('reports stale_unsaved (with the plan of the saved order) when the editor has unsaved edits', async () => {
    const { view, scheduler } = setup();
    editUnsaved(view);
    expect(state(view).kind).toBe('idle');
    expect(view.result.current.sim.unsaved).toBe(true);
    await run(view);
    const s = state(view);
    expect(s.kind).toBe('stale_unsaved');
    expect(s.kind === 'stale_unsaved' && s.plan.steps).toHaveLength(3);
    // the board shows the draft order: a replay on it would light the wrong cords
    expect(scheduler.pending).toBe(0);
  });

  it('a replay that is running stops at stale_unsaved when a reorder is made', async () => {
    const { view, scheduler } = setup();
    await run(view);
    expect(state(view).kind).toBe('playing');
    editUnsaved(view);
    expect(state(view).kind).toBe('stale_unsaved');
    expect(scheduler.pending).toBe(0);
  });

  it('a request in flight when a reorder is made ends as stale_unsaved, not as a replay', async () => {
    const d = deferred<Res>();
    const { view, scheduler } = setup({ call: () => d.promise });
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    editUnsaved(view);
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('stale_unsaved');
    expect(scheduler.pending).toBe(0);
  });

  it('a finished replay becomes stale_unsaved when a reorder is made', async () => {
    const { view } = setup({ reduced: true });
    await run(view);
    expect(state(view).kind).toBe('done');
    editUnsaved(view);
    expect(state(view).kind).toBe('stale_unsaved');
  });

  it('a request in flight when the edits go away is abandoned, not replayed later', async () => {
    const d = deferred<Res>();
    const signals: (AbortSignal | undefined)[] = [];
    const { view, scheduler } = setup({
      call: (_n, o) => {
        signals.push(o?.signal);
        return d.promise;
      },
    });
    editUnsaved(view);
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    clearEdits(view);
    expect(state(view).kind).toBe('idle');
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('idle');
    expect(scheduler.pending).toBe(0);
  });

  it('once the edits are gone (saved or discarded) the old result is dropped: idle', async () => {
    const { view } = setup();
    editUnsaved(view);
    await run(view);
    clearEdits(view);
    expect(state(view).kind).toBe('idle');
    expect(view.result.current.sim.unsaved).toBe(false);
  });

  it('edits of another route do not count', async () => {
    const { view } = setup();
    editUnsaved(view, 'other');
    expect(view.result.current.sim.unsaved).toBe(false);
    await run(view);
    expect(state(view).kind).toBe('playing');
  });

  it('a pending conflict counts as unsaved', async () => {
    const { view } = setup();
    act(() => {
      view.result.current.ed[1]((prev) => ({ ...prev, name: 'fast', status: 'conflict' }));
    });
    expect(view.result.current.sim.unsaved).toBe(true);
  });
});

describe('useSimulate: no write call, no secret', () => {
  it('the client it is given has simulateRoute and nothing else; the hook touches nothing else', async () => {
    const touched: string[] = [];
    const base = clientOf(() => Promise.resolve(THREE));
    const client = new Proxy(base, {
      get(t, k) {
        touched.push(String(k));
        return Reflect.get(t, k) as unknown;
      },
    });
    const { view } = setup();
    view.rerender({ name: 'fast', client, reduced: false });
    await run(view);
    expect(new Set(touched)).toEqual(new Set(['simulateRoute']));
  });
});

describe('useSimulate: the config changes under an answer (review I1)', () => {
  const at = (v: Harness, p: (o: Partial<Props>) => Props, basis: string) =>
    v.rerender(p({ basis }));

  it('a finished replay is dropped when the config it was about is replaced', async () => {
    const { view, scheduler, props } = setup();
    view.rerender(props({ basis: 'e1' }));
    await run(view);
    for (let i = 0; i < 5; i++) act(() => void scheduler.tick());
    expect(state(view).kind).toBe('done');
    at(view, props, 'e2');
    expect(state(view).kind).toBe('idle');
  });

  it('a replay in progress stops at once: no timer is left', async () => {
    const { view, scheduler, props } = setup();
    view.rerender(props({ basis: 'e1' }));
    await run(view);
    expect(state(view).kind).toBe('playing');
    at(view, props, 'e2');
    expect(state(view).kind).toBe('idle');
    expect(scheduler.pending).toBe(0);
  });

  it('an answer that was asked for under the old config is ignored when it arrives', async () => {
    const d = deferred<Res>();
    const { view, props } = setup({ call: () => d.promise });
    view.rerender(props({ basis: 'e1' }));
    let p!: Promise<void>;
    act(() => {
      p = view.result.current.sim.run();
    });
    expect(state(view).kind).toBe('loading');
    at(view, props, 'e2');
    expect(state(view).kind).toBe('idle');
    await act(async () => {
      d.resolve(THREE);
      await p;
    });
    expect(state(view).kind).toBe('idle');
  });

  it('an unsaved-stale answer is dropped too', async () => {
    const { view, props } = setup();
    view.rerender(props({ basis: 'e1' }));
    editUnsaved(view);
    await run(view);
    expect(state(view).kind).toBe('stale_unsaved');
    at(view, props, 'e2');
    expect(state(view).kind).toBe('idle');
  });

  it('the same basis keeps the answer (a re-render is not a change)', async () => {
    const { view, props } = setup({ reduced: true });
    view.rerender(props({ basis: 'e1', reduced: true }));
    await run(view);
    expect(state(view).kind).toBe('done');
    view.rerender(props({ basis: 'e1', reduced: true }));
    expect(state(view).kind).toBe('done');
  });
});

describe('how long a replay takes (review M2, H19)', () => {
  const many = (n: number): Res => ({
    route: 'fast',
    attempts: Array.from({ length: n }, (_, i) => ({ target: `t/${i}`, key_name: 'k' })),
  });

  it('is 380 ms a step for a route a person wrote', async () => {
    expect(REPLAY_STEP_MS).toBe(380);
    expect([1, 3, 8, 15].map(stepMsFor)).toEqual([380, 380, 380, 380]);
    const { view, scheduler } = setup();
    await run(view);
    expect(scheduler.delays).toEqual([380]);
  });

  it('never runs longer than the cap, however many steps the relay lists', async () => {
    expect(REPLAY_MAX_MS).toBe(6000);
    for (const n of [16, 40, 100]) {
      expect(stepMsFor(n) * n).toBeLessThanOrEqual(6000);
      expect(stepMsFor(n)).toBeGreaterThan(0);
    }
    const { view, scheduler } = setup({ call: () => Promise.resolve(many(100)) });
    await run(view);
    while (scheduler.pending > 0) act(() => void scheduler.tick());
    expect(state(view).kind).toBe('done');
    const total = scheduler.delays.reduce((a, b) => a + b, 0);
    expect(scheduler.delays).toHaveLength(100);
    expect(total).toBeLessThanOrEqual(6000);
    expect(total).toBeGreaterThan(3000); // it still shows something, not a flash
  });
});
