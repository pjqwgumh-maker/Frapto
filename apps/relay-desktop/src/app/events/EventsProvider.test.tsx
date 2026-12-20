// SPDX-License-Identifier: Apache-2.0
import {
  Secret,
  type ConnectionSource,
  type RelayEvent,
  type ResyncReason,
  type StreamStatus,
} from '@frapto/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n';
import { ConnectionProvider } from '../connection/ConnectionProvider';
import { qk } from '../queries/keys';
import { EventsProvider } from './EventsProvider';

interface H {
  onEvent(e: RelayEvent): void;
  onStatus(s: StreamStatus): void;
  onResync(r: ResyncReason): void;
}
const src: ConnectionSource = {
  kind: 'tauri',
  get: () => Promise.resolve({ baseUrl: 'http://127.0.0.1:1', token: new Secret('t') }),
  refresh: () => Promise.resolve({ baseUrl: 'http://127.0.0.1:1', token: new Secret('t') }),
};
const ev = (type: string): RelayEvent =>
  ({ seq: 1, ts: '2026-12-20T00:00:00Z', type, data: {} }) as unknown as RelayEvent;

describe('EventsProvider', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  async function mount() {
    let h!: H;
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    render(
      <QueryClientProvider client={qc}>
        <ConnectionProvider
          source={src}
          fetch={
            vi.fn(() =>
              Promise.resolve(new Response('{"status":"ok"}', { status: 200 })),
            ) as unknown as typeof fetch
          }
          openStream={(_s, handlers) => {
            h = handlers;
            return { status: { state: 'open' }, close() {}, retry() {} };
          }}
        >
          <EventsProvider flushMs={50}>
            <span>child</span>
          </EventsProvider>
        </ConnectionProvider>
      </QueryClientProvider>,
    );
    await vi.waitFor(() => expect(h).toBeDefined());
    return { h, spy };
  }

  it('coalesces a burst of events into one invalidation per key', async () => {
    const { h, spy } = await mount();
    act(() => {
      for (let i = 0; i < 20; i++) h.onEvent(ev('request.completed'));
    });
    expect(spy).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(80));
    const keys = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys.sort()).toEqual([JSON.stringify(qk.health), JSON.stringify(qk.logs)].sort());
  });

  it('a resync invalidates everything', async () => {
    const { h, spy } = await mount();
    act(() => h.onResync('token_rotated'));
    expect(spy).toHaveBeenCalledWith();
  });

  it('announces a summary at most once per second in one polite region', async () => {
    const { h } = await mount();
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('');
    act(() => {
      for (let i = 0; i < 5; i++) h.onEvent(ev('request.completed'));
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(region).toHaveTextContent('');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(region.textContent).toMatch(/5/);
    act(() => h.onEvent(ev('breaker.changed')));
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(region).toHaveTextContent(''); // other events are not announced; the old text is cleared
  });
});
