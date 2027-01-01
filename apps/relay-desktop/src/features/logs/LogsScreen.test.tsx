// SPDX-License-Identifier: Apache-2.0
import { Secret } from '@frapto/api-client';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { LogsScreen } from './LogsScreen';
import { invalidationsFor } from '../../app/events/invalidate';
import { LOG_MAX } from './logFilters';
import { logListKey } from './useLogs';
import { completed, log, many, renderLogs } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
});
afterEach(() => vi.restoreAllMocks());

const items = async () =>
  within(await screen.findByRole('list', { name: 'Requests, newest first' })).findAllByRole(
    'listitem',
  );
const rowsIn = () => within(screen.getByRole('list', { name: 'Requests, newest first' }));
const scrollTo = (y: number) => {
  (window as unknown as { scrollY: number }).scrollY = y;
  fireEvent.scroll(window);
};
/** Rows held, as the screen says it (only a window of them is in the DOM). */
const held = () =>
  Number((screen.getByText(/^Requests shown: /).textContent ?? '').replace(/\D/g, ''));
const fresh = (id: string, over = {}) => log(id, { received_at: '2026-12-21T00:00:00Z', ...over });

describe('LogsScreen live rows', () => {
  it('puts a live row at the top when the list is at the top', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    await waitFor(() =>
      expect(rowsIn().getAllByRole('listitem')[0]).toHaveTextContent('brand-new'),
    );
  });

  it('prepends live rows without moving the scroll when the user is reading', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(30) });
    await items();
    const before = rowsIn()
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    scrollTo(600);
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    // nothing was inserted above what the user is reading
    expect(
      rowsIn()
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(before);
    expect(rowsIn().queryByText('brand-new')).toBeNull();
  });

  it('shows a "N new" button instead of jumping, and the button brings them in', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(30) });
    await items();
    scrollTo(600);
    h.emit(completed(fresh('live1', { route: 'brand-new' }), 1));
    h.emit(completed(fresh('live2', { route: 'brand-two' }), 2));
    const btn = await screen.findByRole('button', { name: 'Show new requests (2)' });
    const scrollSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    await userEvent.click(btn);
    expect(scrollSpy).toHaveBeenCalled();
    scrollTo(0);
    await waitFor(() => expect(rowsIn().getByText('brand-new')).toBeInTheDocument());
    expect(rowsIn().getByText('brand-two')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show new requests/ })).toBeNull();
  });

  it('holds rows while paused by hand, and resumes with them', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    await userEvent.click(screen.getByRole('button', { name: 'Pause live updates' }));
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    expect(rowsIn().queryByText('brand-new')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Resume live updates' }));
    await waitFor(() => expect(rowsIn().getByText('brand-new')).toBeInTheDocument());
  });

  it('never calls itself live while the connection is down', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    expect(screen.getAllByText('Live').length).toBeGreaterThan(0);
    h.rerenderState({
      kind: 'lost',
      since: 1,
      lastGood: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
    });
    expect(screen.queryAllByText('Live')).toHaveLength(0);
    expect(screen.getAllByText('Not live').length).toBeGreaterThan(0);
    // the last rows are still there, labelled as the last known
    expect(rowsIn().getAllByRole('listitem')).toHaveLength(3);
  });

  it('does not announce each request in its own live region', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    const region = document.querySelector('[data-live-region]') as HTMLElement;
    expect(region).toHaveAttribute('aria-live', 'polite');
    const before = region.textContent;
    for (let i = 0; i < 20; i++) h.emit(completed(fresh(`l${i}`), i));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(region.textContent).toBe(before);
  });

  it('keeps at most LOG_MAX rows, and says older ones are dropped only once one was', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(LOG_MAX), ignoreLimit: true });
    await items();
    expect(screen.queryByText(/Only the newest 2,000 are kept/)).toBeNull();
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    await waitFor(() => expect(rowsIn().getByText('brand-new')).toBeInTheDocument(), {
      timeout: 20_000,
    });
    expect(held()).toBe(LOG_MAX);
    expect(screen.getByText(/Narrow with the filters to see older requests/)).toBeInTheDocument();
  }, 30_000);

  it('says "at least" when more rows waited than the ring holds', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    scrollTo(600);
    for (let i = 0; i < LOG_MAX + 5; i++) h.emit(completed(fresh(`w${i}`), i));
    expect(
      await screen.findByRole('button', { name: /Show new requests \(2,005\+\)/ }),
    ).toBeInTheDocument();
  }, 30_000);

  it('unsubscribes on unmount', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(1) });
    await items();
    expect(h.listenerCount()).toBeGreaterThan(0);
    h.unmount();
    expect(h.listenerCount()).toBe(0);
  });
});

describe('LogsScreen rows', () => {
  const failing = log('bad', {
    status: 503,
    class: 'all_targets_failed',
    target: '',
    attempts: [
      { seq: 1, target: 'a/m', key_name: 'k', class: 'rate_limited', duration_ms: 3 },
      { seq: 2, target: 'b/m', key_name: 'k', class: 'server', duration_ms: 4 },
    ],
  });
  const fork = log('fork', {
    attempts: [
      { seq: 1, target: 'bad/m', key_name: 'k', class: 'rate_limited', duration_ms: 3 },
      { seq: 2, target: 'good/m', key_name: 'k', duration_ms: 4 },
    ],
  });

  it('failed rows have a × shape and a class label', async () => {
    renderLogs(<LogsScreen />, { logs: [failing] });
    const row = (await items())[0] as HTMLElement;
    expect(row.querySelector('[data-shape="failed"]')).not.toBeNull();
    expect(row).toHaveTextContent('Failed');
    expect(row).toHaveTextContent('All targets failed');
    expect(row).toHaveTextContent('503');
  });

  it('fallback rows show the fork marker', async () => {
    renderLogs(<LogsScreen />, { logs: [fork] });
    const row = (await items())[0] as HTMLElement;
    expect(row.querySelector('[data-shape="fallback"]')).not.toBeNull();
    expect(row).toHaveTextContent('Fallback');
    expect(row).toHaveTextContent('bad/m rate_limited → good/m ok');
  });

  it('a canceled request does not read "ok" in its trail', async () => {
    renderLogs(<LogsScreen />, {
      logs: [
        log('c', {
          status: 499,
          class: 'client_canceled',
          attempts: [{ seq: 1, target: 'a/m', key_name: 'k', duration_ms: 1 }],
        }),
      ],
    });
    const row = (await items())[0] as HTMLElement;
    expect(row).toHaveTextContent('a/m client_canceled');
    expect(row).not.toHaveTextContent('a/m ok');
  });

  it('shows server strings as text, never as markup', async () => {
    const evil = log('x', { route: '<b id="pwn">r</b>', target: '<img src=x onerror=alert(1)>' });
    renderLogs(<LogsScreen />, { logs: [evil] });
    await items();
    expect(document.querySelector('#pwn, img')).toBeNull();
    expect(rowsIn().getByText('<b id="pwn">r</b>')).toBeInTheDocument();
  });

  it('2000 rows are all held and counted, and a window of them is rendered (layout is measured in e2e)', async () => {
    renderLogs(<LogsScreen />, { logs: many(2000), ignoreLimit: true });
    await items();
    expect(held()).toBe(2000);
    expect(rowsIn().getAllByRole('listitem').length).toBeLessThanOrEqual(40);
    expect(rowsIn().getAllByRole('listitem')[0]).toHaveAttribute('aria-setsize', '2000');
  }, 30_000);

  it('moves along the list with the arrow keys and opens a row with Enter', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(5) });
    const rows = await items();
    const first = within(rows[0] as HTMLElement).getByRole('button');
    first.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(within(rows[1] as HTMLElement).getByRole('button')).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(within(rows[4] as HTMLElement).getByRole('button')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(h.path()).toBe('/logs/r1');
  });

  it('the list is one tab stop', async () => {
    renderLogs(<LogsScreen />, { logs: many(5) });
    await items();
    const stops = rowsIn()
      .getAllByRole('button')
      .filter((b) => b.tabIndex === 0);
    expect(stops).toHaveLength(1);
  });

  it('never writes to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    h.emit(completed(fresh('l1')));
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe('LogsScreen states', () => {
  it('empty state links to the test chat', async () => {
    renderLogs(<LogsScreen />, { logs: [] });
    await screen.findByText('No requests logged yet');
    await userEvent.click(screen.getByRole('button', { name: 'Send a test chat' }));
    await screen.findByTestId('test-chat');
  });

  it('offers to read again when the list cannot be read', async () => {
    const h = renderLogs(<LogsScreen />, { logs: null });
    await screen.findByText('The request log could not be read');
    h.client.listLogs.mockResolvedValue({ requests: many(2) });
    await userEvent.click(screen.getByRole('button', { name: 'Read the log again' }));
    await items();
  });

  it('asks the relay for failed requests only, and says when nothing matches', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ errors: true })),
    );
    await screen.findByText('No request matches these filters');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await items();
  });

  it('searches route, target and id on the client only', async () => {
    const h = renderLogs(<LogsScreen />, {
      logs: [log('aaa', { target: 'groq/x' }), log('bbb', { target: 'gemini/y' })],
    });
    await items();
    const calls = h.client.listLogs.mock.calls.length;
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search' }), 'gemini');
    await waitFor(() => expect(rowsIn().getAllByRole('listitem')).toHaveLength(1));
    expect(h.client.listLogs.mock.calls.length).toBe(calls);
  });

  it('deep link #/logs/:id opens the detail and fetches getLog', async () => {
    const r = log('req_deep', {
      status: 503,
      class: 'all_targets_failed',
      attempts: [{ seq: 1, target: 'a/m', key_name: 'k', class: 'server', duration_ms: 3 }],
    });
    const h = renderLogs(<LogsScreen />, { logs: [], one: r, at: '/logs/req_deep' });
    await screen.findByRole('heading', { name: 'Request details' });
    await waitFor(() =>
      expect(h.client.getLog).toHaveBeenCalledWith('req_deep', expect.anything()),
    );
    await screen.findByText('No target served this request.');
    expect(screen.getByText(/Prompts and replies are never stored/)).toBeInTheDocument();
  });

  it('says a request that left the log is gone, and goes back to the list', async () => {
    const { AdminApiError } = await import('@frapto/api-client');
    const h = renderLogs(<LogsScreen />, {
      logs: many(2),
      at: '/logs/old',
      getLog: async () => {
        throw new AdminApiError({ status: 404, type: 'not_found', message: 'not found' });
      },
    });
    await screen.findByText('This request is no longer in the log');
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(h.path()).toBe('/logs');
  });
});

describe('LogsScreen live rows under filters, duplicates, paging, resync, focus', () => {
  const choose = (route: string) =>
    userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), route);

  it('a live row outside the active route filter is not shown and not counted', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(30) });
    await items();
    await choose('main');
    scrollTo(600);
    h.emit(completed(fresh('o1', { route: 'other' }), 1));
    expect(screen.queryByRole('button', { name: /Show new requests/ })).toBeNull();
    h.emit(completed(fresh('m1', { route: 'main' }), 2));
    await screen.findByRole('button', { name: 'Show new requests (1)' });
  });

  it('a live success under "failed only" is not counted; a failure is', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(30, (i) => (i % 2 ? { status: 500 } : {})) });
    await items();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await waitFor(() => expect(held()).toBeLessThan(30));
    scrollTo(600);
    h.emit(completed(fresh('ok1', { status: 200 }), 1));
    h.emit(completed(fresh('bad1', { status: 503 }), 2));
    await screen.findByRole('button', { name: 'Show new requests (1)' });
  });

  it('an event whose id is already in the list adds nothing', async () => {
    const rows = many(5);
    const h = renderLogs(<LogsScreen />, { logs: rows });
    await items();
    h.emit(completed(rows[2] as (typeof rows)[number], 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(rowsIn().getAllByRole('listitem')).toHaveLength(5);
    scrollTo(600);
    h.emit(completed(rows[1] as (typeof rows)[number], 2));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('button', { name: /Show new requests/ })).toBeNull();
  });

  it('a burst of events is one render pass and one count', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    scrollTo(600);
    for (let i = 0; i < 300; i++) h.emit(completed(fresh(`b${i}`), i));
    await screen.findByRole('button', { name: 'Show new requests (300)' });
  });

  it('"Load older requests" asks for more, and at the relay limit says to narrow down', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(1000) });
    await items();
    expect(held()).toBe(100);
    const more = () => screen.getByRole('button', { name: 'Load older requests' });
    await userEvent.click(more());
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 300 })),
    );
    for (const n of [500, 700, 900, 1000]) {
      await waitFor(() => expect(held()).toBeGreaterThan(n - 201));
      await userEvent.click(more());
      await waitFor(() =>
        expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: n })),
      );
    }
    await waitFor(() => expect(held()).toBe(1000));
    expect(screen.getByText(/Relay returns at most 1,000 at a time/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older requests' })).toBeNull();
  }, 20_000);

  it('going back to a smaller filter set starts from one page again', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(1000) });
    await items();
    await userEvent.click(screen.getByRole('button', { name: 'Load older requests' }));
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 300 })),
    );
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ errors: true, limit: 100 }),
      ),
    );
  });

  it("does not show the previous filter's rows while the new filter is read", async () => {
    let release: () => void = () => undefined;
    const h = renderLogs(<LogsScreen />, {
      logs: many(5, (i) => ({ route: i % 2 ? 'main' : 'alt' })),
    });
    await items();
    h.client.listLogs.mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = () => res({ requests: [] });
        }),
    );
    await choose('alt');
    expect(screen.getByText('Reading the request log')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Requests, newest first' })).toBeNull();
    release();
    await screen.findByText('No request matches these filters');
  });

  it('a resync (all queries invalidated) reads the list again; request events do not', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    const n = h.client.listLogs.mock.calls.length;
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(h.client.listLogs.mock.calls.length).toBeGreaterThan(n));
    const key = logListKey('', false, 100);
    const keys = invalidationsFor(completed(log('x')));
    expect(keys.some((k) => k.every((part, i) => key[i] === part))).toBe(false);
  });

  it('holds new rows while a row has focus, and catches up when focus leaves', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(5) });
    const rows = await items();
    act(() =>
      within(rows[0] as HTMLElement)
        .getByRole('button')
        .focus(),
    );
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    expect(
      await screen.findByRole('button', { name: 'Show new requests (1)' }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Paused while you read').length).toBeGreaterThan(0);
    expect(rowsIn().queryByText('brand-new')).toBeNull();
    act(() => (document.activeElement as HTMLElement).blur());
    await waitFor(() => expect(rowsIn().getByText('brand-new')).toBeInTheDocument());
    expect(screen.getAllByText('Live').length).toBeGreaterThan(0);
  });

  it('the tail is not left held when the focused row disappears', async () => {
    renderLogs(<LogsScreen />, { logs: many(5) });
    const rows = await items();
    act(() =>
      within(rows[0] as HTMLElement)
        .getByRole('button')
        .focus(),
    );
    expect(screen.getAllByText('Paused while you read').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await screen.findByText('No request matches these filters');
    expect(screen.queryAllByText('Paused while you read')).toHaveLength(0);
    expect(screen.getAllByText('Live').length).toBeGreaterThan(0);
  });

  it('Escape closes the detail and puts focus back on the row', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(5) });
    const rows = await items();
    const btn = within(rows[2] as HTMLElement).getByRole('button');
    btn.focus();
    await userEvent.keyboard('{Enter}');
    const heading = await screen.findByRole('heading', { name: 'Request details' });
    await waitFor(() => expect(heading).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    expect(h.path()).toBe('/logs');
    await waitFor(() =>
      expect(
        within(rowsIn().getAllByRole('listitem')[2] as HTMLElement).getByRole('button'),
      ).toHaveFocus(),
    );
  });

  it('shows the time zone with the full time of a row', async () => {
    renderLogs(<LogsScreen />, { logs: [log('z', { received_at: '2026-12-20T09:30:00Z' })] });
    const row = (await items())[0] as HTMLElement;
    const time = row.querySelector('time') as HTMLElement;
    expect(time.getAttribute('title')).toMatch(/2026/);
    expect(time.getAttribute('title')).toMatch(/[A-Z]{3,5}|GMT|UTC/);
  });
});
