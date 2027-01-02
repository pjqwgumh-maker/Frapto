// SPDX-License-Identifier: Apache-2.0
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StreamInterrupted } from '@frapto/relay-client/browser';
import { depsFor, done, REQ, scripted, text } from './testkit';
import { useChatTurn } from './useChatTurn';

describe('useChatTurn', () => {
  it('runs a turn to completion, exposes each state and returns the final one', async () => {
    const backend = scripted([text('Hel'), text('lo'), done()]);
    const { result } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    expect(result.current.state.status).toBe('idle');
    let final: unknown;
    await act(async () => {
      final = await result.current.send(REQ);
    });
    expect(result.current.state.status).toBe('complete');
    expect(result.current.state.text).toBe('Hello');
    expect(final).toEqual(result.current.state);
  });

  it('a function for the deps is called at each send, not at render (nothing is built for a send that never comes)', async () => {
    const first = scripted([text('a'), done()]);
    const second = scripted([text('b'), done()]);
    const make = vi.fn().mockReturnValueOnce(depsFor(first)).mockReturnValueOnce(depsFor(second));
    const { result, rerender } = renderHook(() => useChatTurn(make, 'c1'));
    rerender();
    expect(make).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.send(REQ);
    });
    expect(result.current.state.text).toBe('a');
    await act(async () => {
      await result.current.send(REQ);
    });
    expect(make).toHaveBeenCalledTimes(2);
    expect(result.current.state.text).toBe('b');
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);
  });

  it('a turn whose dependencies break ends with an unknown outcome (the safe reading), shows no text of the error, and does not lock the next one', async () => {
    const good = scripted([text('fine'), done()]);
    const broken = {
      ...depsFor(scripted([])),
      display: () => {
        throw new Error('boom SECRET-TEXT');
      },
    };
    const make = vi.fn().mockReturnValueOnce(broken).mockReturnValueOnce(depsFor(good));
    const { result } = renderHook(() => useChatTurn(make, 'c1'));
    let first: Awaited<ReturnType<typeof result.current.send>> = null;
    await act(async () => {
      first = await result.current.send(REQ);
    });
    expect(first).not.toBeNull();
    expect(first!.status).toBe('unknown');
    expect(result.current.state.status).toBe('unknown');
    expect(JSON.stringify(result.current.state)).not.toContain('SECRET-TEXT');
    await act(async () => {
      await result.current.send(REQ);
    });
    expect(result.current.state.text).toBe('fine');
  });

  it('useChatTurn unmounting mid-stream aborts the call', async () => {
    const backend = scripted([text('abc '), { abortable: true }]);
    const { result, unmount } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.send(REQ);
    });
    await waitFor(() => expect(backend.pulled).toBe(2));
    expect(backend.signals[0]?.aborted).toBe(false);
    unmount();
    expect(backend.signals[0]?.aborted).toBe(true);
    // The promise still settles, with the stopped state, so the caller can save what arrived.
    const final = (await pending) as { status: string; text: string };
    expect(final.status).toBe('stopped');
    expect(final.text).toBe('abc ');
  });

  it('switching to another conversation aborts the running call and shows an idle turn', async () => {
    const backend = scripted([text('abc '), { abortable: true }]);
    const { result, rerender } = renderHook(({ id }) => useChatTurn(depsFor(backend), id), {
      initialProps: { id: 'c1' },
    });
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.send(REQ);
    });
    await waitFor(() => expect(result.current.state.status).toBe('streaming'));
    rerender({ id: 'c2' });
    await act(async () => {
      await pending;
    });
    expect(backend.signals[0]?.aborted).toBe(true);
    expect(result.current.state.status).toBe('idle');
    expect(result.current.state.text).toBe('');
  });

  it('a late event from the old conversation does not show up in the turn of the new one', async () => {
    const queued: Array<() => void> = [];
    const oldBackend = scripted([text('old '), text('words '), { abortable: true }]);
    const newBackend = scripted([text('new '), { abortable: true }]);
    let calls = 0;
    const backend = {
      stream: (req: typeof REQ, signal: AbortSignal) =>
        (calls++ === 0 ? oldBackend : newBackend).stream(req, signal),
    };
    const deps = depsFor(backend, {
      now: () => 1,
      // The second chunk of the old turn waits in the driver for a frame that never comes on its own.
      scheduleFlush: (f) => {
        queued.push(f);
        return () => {};
      },
    });
    const { result, rerender } = renderHook(({ id }) => useChatTurn(deps, id), {
      initialProps: { id: 'c1' },
    });
    let oldTurn: Promise<unknown> = Promise.resolve();
    act(() => {
      oldTurn = result.current.send(REQ);
    });
    await waitFor(() => expect(oldBackend.pulled).toBe(3));
    expect(result.current.state.text).toBe('old ');
    // Switch, and start the new conversation's turn before the old driver has reacted to its abort.
    rerender({ id: 'c2' });
    let newTurn: Promise<unknown> = Promise.resolve();
    act(() => {
      newTurn = result.current.send(REQ);
    });
    await act(async () => {
      await oldTurn;
    });
    expect(result.current.state.status).toBe('streaming');
    expect(result.current.state.text).toBe('new ');
    expect(result.current.state.text).not.toContain('words');
    await act(async () => {
      result.current.stop();
      await newTurn;
    });
  });

  it('stop() ends the turn as stopped and keeps what had arrived', async () => {
    const backend = scripted([text('partial answer '), { abortable: true }]);
    const { result } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.send(REQ);
    });
    await waitFor(() => expect(result.current.state.status).toBe('streaming'));
    await act(async () => {
      result.current.stop();
      await pending;
    });
    expect(result.current.state.status).toBe('stopped');
    expect(result.current.state.text).toBe('partial answer ');
    expect(result.current.state.errorCode).toBeUndefined();
  });

  it('a second send while a turn is running is ignored (one call at a time)', async () => {
    const backend = scripted([text('x '), { abortable: true }]);
    const { result } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    let first: Promise<unknown> = Promise.resolve();
    let second: unknown = 'unset';
    act(() => {
      first = result.current.send(REQ);
    });
    await waitFor(() => expect(result.current.state.status).toBe('streaming'));
    await act(async () => {
      second = await result.current.send(REQ);
    });
    expect(second).toBeNull();
    expect(backend.calls).toBe(1);
    await act(async () => {
      result.current.stop();
      await first;
    });
  });

  it('after a turn ended, send starts a fresh turn', async () => {
    const backend = scripted([new StreamInterrupted('dropped', 'm', '')]);
    const { result } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    await act(async () => {
      await result.current.send(REQ);
    });
    expect(result.current.state.status).toBe('unknown');
    await act(async () => {
      await result.current.send(REQ);
    });
    expect(backend.calls).toBe(2);
    expect(result.current.state.status).toBe('unknown');
  });

  it('no conversation text reaches the console while it runs', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const backend = scripted([text('private words'), done()]);
    const { result, unmount } = renderHook(() => useChatTurn(depsFor(backend), 'c1'));
    await act(async () => {
      await result.current.send(REQ);
    });
    unmount();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
