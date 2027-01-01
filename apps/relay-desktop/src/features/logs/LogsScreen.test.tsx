// SPDX-License-Identifier: Apache-2.0
import { AdminApiError, Secret } from '@frapto/api-client';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import { spoken } from '../../test/live';
import i18n from '../../i18n';
import { LogsScreen } from './LogsScreen';
import { invalidationsFor } from '../../app/events/invalidate';
import { LOG_MAX } from './logFilters';
import { logListKey } from './useLogs';
import { completed, log, many, renderLogs } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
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

  it('does not say that the connection is down: the shell says it once, for the whole app', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    expect(spoken()).toMatch(/Live/);
    h.rerenderState({
      kind: 'lost',
      since: 1,
      lastGood: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
    });
    expect(spoken()).not.toMatch(/Not live|lost|stale|Reconnect/i);
    const banner = document.querySelector('.fr-banner');
    expect(banner).not.toBeNull();
    expect(banner).not.toHaveAttribute('role');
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
    const region = document.querySelector('[data-announcer]') as HTMLElement;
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
    expect(
      screen.getByText(/outcome, target and search only cover what is loaded/),
    ).toBeInTheDocument();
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

describe('LogsScreen outcome and target filters', () => {
  const twoAttempts = [
    { seq: 1, target: 'bad/m', key_name: 'k', class: 'rate_limited', duration_ms: 1 },
    { seq: 2, target: 'good/m', key_name: 'k', duration_ms: 1 },
  ];
  /** 10 rows: r1..r10. i % 5 === 0 failed (2), i % 3 === 0 fallback (3), the rest served (5). */
  const mix = () =>
    many(10, (i) =>
      i % 5 === 0
        ? { status: 503, target: '', route: 'main' }
        : i % 3 === 0
          ? { attempts: twoAttempts, target: 'good/m', route: 'alt' }
          : { route: i % 2 ? 'main' : 'alt', target: i % 2 ? 'groq/llama-3.3-70b' : 'good/m' },
    );
  const radio = (name: RegExp) => screen.getByRole('radio', { name });
  const count = () => document.querySelector('.logs-count')?.textContent;

  it('filters by outcome and shows "N of M"', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    expect(count()).toBe('Requests shown: 10');
    expect(radio(/^All 10$/)).toBeChecked();
    expect(radio(/^Served 5$/)).toBeInTheDocument();
    expect(radio(/^Fallback 3$/)).toBeInTheDocument();
    expect(radio(/^Failed 2$/)).toBeInTheDocument();

    await userEvent.click(radio(/^Failed/));
    await waitFor(() => expect(count()).toBe('Requests shown: 2 of 10'));
    expect(await items()).toHaveLength(2);
    for (const li of await items()) expect(li.querySelector('[data-kind="failed"]')).not.toBeNull();

    await userEvent.click(radio(/^Fallback/));
    await waitFor(() => expect(count()).toBe('Requests shown: 3 of 10'));
    expect(await items()).toHaveLength(3);
    for (const li of await items())
      expect(li.querySelector('[data-kind="fallback"]')).not.toBeNull();

    await userEvent.click(radio(/^Served/));
    await waitFor(() => expect(count()).toBe('Requests shown: 5 of 10'));

    await userEvent.click(radio(/^All/));
    await waitFor(() => expect(count()).toBe('Requests shown: 10'));
  });

  it('the counts on the choices follow the other filters, not the outcome', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), 'main');
    // main is 10 and 5 (failed) and 1 and 7 (served at once)
    await screen.findByRole('radio', { name: /^All 4$/ });
    expect(radio(/^Failed 2$/)).toBeInTheDocument();
    expect(radio(/^Served 2$/)).toBeInTheDocument();
    expect(radio(/^Fallback 0$/)).toBeInTheDocument();
    await userEvent.click(radio(/^Failed/));
    // choosing an outcome does not change the counts of the others
    expect(radio(/^All 4$/)).toBeInTheDocument();
    expect(radio(/^Served 2$/)).toBeInTheDocument();
  });

  it('a search that matches nothing brings every choice to 0, All included', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    await userEvent.type(screen.getByRole('searchbox'), 'zzzz-nothing');
    await screen.findByRole('radio', { name: /^All 0$/ });
    expect(radio(/^Served 0$/)).toBeInTheDocument();
    expect(radio(/^Failed 0$/)).toBeInTheDocument();
  });

  it('does not print counts of 0 for a log that could not be read', async () => {
    renderLogs(<LogsScreen />, { logs: null });
    await screen.findByText('The request log could not be read');
    expect(radio(/^Served$/)).toBeInTheDocument();
    expect(document.querySelector('.logs-outcome__n')).toBeNull();
  });

  it('the outcome choices are a radio group with a name, operable by arrow keys', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    const group = screen.getByRole('radiogroup', { name: 'Outcome' });
    expect(within(group).getAllByRole('radio')).toHaveLength(4);
    act(() => radio(/^All/).focus());
    await userEvent.keyboard('{ArrowRight}');
    expect(radio(/^Served/)).toBeChecked();
    await waitFor(() => expect(count()).toBe('Requests shown: 5 of 10'));
  });

  it('filters by target, exactly, from the targets that were seen', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    const sel = screen.getByRole('combobox', { name: 'Target' });
    const opts = within(sel)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(opts).toEqual(['All targets', 'good/m', 'groq/llama-3.3-70b']);
    await userEvent.selectOptions(sel, 'good/m');
    await waitFor(() => expect(count()).toMatch(/^Requests shown: \d+ of 10$/));
    for (const li of await items()) expect(li.textContent).toContain('good/m');
  });

  it('the target choices come from the chosen route only', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), 'main');
    const sel = screen.getByRole('combobox', { name: 'Target' });
    await waitFor(() =>
      expect(
        within(sel)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['All targets', 'groq/llama-3.3-70b']),
    );
  });

  it('zero matches shows a filtered-empty state with a clear button, not the first-run empty state', async () => {
    renderLogs(<LogsScreen />, { logs: many(5) }); // every row served at once
    await items();
    await userEvent.click(radio(/^Failed/));
    await screen.findByText('No request matches these filters');
    expect(screen.queryByText('No requests logged yet')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send a test chat' })).toBeNull();
    // the filters stay in reach
    expect(radio(/^Failed 0$/)).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await items()).toHaveLength(5);
    expect(radio(/^All 5$/)).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Target' })).toHaveValue('');
  });

  it('the target menu lists the targets of the chosen route only, and keeps the chosen one', async () => {
    renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    const menu = () =>
      within(screen.getByRole('combobox', { name: 'Target' }))
        .getAllByRole('option')
        .map((o) => o.textContent);
    expect(menu()).toContain('groq/llama-3.3-70b');
    expect(menu()).toContain('good/m');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Target' }), 'good/m');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), 'main');
    // nothing on route main went to good/m: the choice is still there to see and to undo
    await screen.findByText('No request matches these filters');
    expect(menu()).toContain('good/m');
    expect(screen.getByRole('combobox', { name: 'Target' })).toHaveValue('good/m');
    expect(menu()).toContain('groq/llama-3.3-70b');
    expect(menu()).not.toContain('');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Target' }), '');
    // main has groq only (and the failed rows that reached none)
    expect(menu().filter((x) => x && x !== 'All targets')).toEqual(['groq/llama-3.3-70b']);
  });

  it('the target menu is cut off at 200 targets, so a long tail does not make a huge menu', async () => {
    renderLogs(<LogsScreen />, {
      logs: many(260, (i) => ({ target: `t${String(i).padStart(3, '0')}/m` })),
      ignoreLimit: true,
    });
    await items();
    const opts = within(screen.getByRole('combobox', { name: 'Target' })).getAllByRole('option');
    expect(opts).toHaveLength(201); // all targets + 200
  });

  it('does not announce a result while the rows are still being read for the new filter', async () => {
    const h = renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    const region = () => document.querySelector('[data-announcer]') as HTMLElement;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const was = h.client.listLogs.getMockImplementation() as NonNullable<
      ReturnType<typeof h.client.listLogs.getMockImplementation>
    >;
    h.client.listLogs.mockImplementation(async (q) => {
      await gate;
      return was(q);
    });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), 'main');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(region().textContent).not.toMatch(/Showing/); // the old rows are still on screen: no claim yet
    release();
    await waitFor(() =>
      expect(region().textContent).toMatch(/Showing 4 of 10 requests|Showing all 4/),
    );
  });

  it('a first-run empty log is still the test-chat invitation, with no filter in play', async () => {
    renderLogs(<LogsScreen />, { logs: [] });
    await screen.findByText('No requests logged yet');
    expect(screen.getByRole('button', { name: 'Send a test chat' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('says the result once when the filters change, not for every request that arrives', async () => {
    const h = renderLogs(<LogsScreen />, { logs: mix() });
    await items();
    const region = () => document.querySelector('[data-announcer]') as HTMLElement;
    expect(region()).toHaveAttribute('aria-live', 'polite');
    expect(region().textContent).not.toMatch(/Showing/);
    await userEvent.click(radio(/^Failed/));
    await waitFor(() => expect(region().textContent).toBe('Showing 2 of 10 requests.'));
    for (let i = 0; i < 15; i++) h.emit(completed(fresh(`l${i}`, { status: 500 }), i));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(region().textContent).toBe('Showing 2 of 10 requests.');
  });

  it('the "Show new" button is on the list\'s own line, so it cannot move the header', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(30) });
    await items();
    scrollTo(600);
    h.emit(completed(fresh('live1', { route: 'brand-new' })));
    const btn = await screen.findByRole('button', { name: 'Show new requests (1)' });
    expect(btn.closest('.logs-head')).toBeNull();
    expect(btn.closest('.logs-tail')).not.toBeNull();
    expect(document.querySelector('.logs-count')?.closest('.logs-tail')).toBe(
      btn.closest('.logs-tail'),
    );
  });
});

describe('LogsScreen when reading the log fails after it worked', () => {
  const broken = () => {
    throw new Error('secret-ish upstream text that must not be shown');
  };

  it('a failed fetch keeps old rows dimmed with a retry banner', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(5) });
    await items();
    h.client.listLogs.mockImplementationOnce(async () => broken());
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    const banner = await screen.findByText('The log could not be updated');
    expect(banner.closest('.fr-banner')).not.toBeNull();
    // the rows that were read before are still there, and marked as out of date
    expect(await items()).toHaveLength(5);
    expect(
      screen
        .getByRole('list', { name: 'Requests, newest first' })
        .closest('[data-read-failed="true"]'),
    ).not.toBeNull();
    // the relay's words are not shown
    expect(document.body.textContent).not.toContain('secret-ish');
    await userEvent.click(screen.getByRole('button', { name: 'Read the log again' }));
    await waitFor(() => expect(screen.queryByText('The log could not be updated')).toBeNull());
    expect(
      screen
        .getByRole('list', { name: 'Requests, newest first' })
        .closest('[data-read-failed="true"]'),
    ).toBeNull();
  });

  it('a broken config file is named, with a way to the editor, while the old rows stay', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(5) });
    await items();
    h.client.listLogs.mockImplementationOnce(async () => {
      throw new AdminApiError({ status: 422, type: 'invalid_config', message: 'line 3: oops' });
    });
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await screen.findByText("Relay's config file has a problem");
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(await items()).toHaveLength(5);
    expect(document.body.textContent).not.toContain('line 3');
  });

  it('with nothing read yet and a broken config file, it points to the editor too', async () => {
    renderLogs(<LogsScreen />, {
      logs: [],
      listError: new AdminApiError({ status: 422, type: 'invalid_config', message: 'line 3' }),
    });
    await screen.findByText("Relay's config file has a problem");
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toBeInTheDocument();
    expect(screen.queryByText('The request log could not be read')).toBeNull();
    expect(document.body.textContent).not.toContain('line 3');
  });

  it('with nothing read yet, it is still the full error state', async () => {
    renderLogs(<LogsScreen />, { logs: null });
    await screen.findByText('The request log could not be read');
    expect(screen.queryByText('The log could not be updated')).toBeNull();
  });

  it('no banner while the log reads fine', async () => {
    renderLogs(<LogsScreen />, { logs: many(3) });
    await items();
    expect(screen.queryByText('The log could not be updated')).toBeNull();
  });
});

describe('LogsScreen filters that reach past the first page (review I2)', () => {
  // 300 requests: the newest 260 were served, the 40 oldest failed. The first read is 100 rows.
  const olderFailures = () =>
    many(300, (i) => (i <= 40 ? { status: 500, target: 'bad/m' } : { target: 'good/m' }));
  const radio = (name: RegExp) => screen.getByRole('radio', { name });
  const count = () => document.querySelector('.logs-count')?.textContent;
  const noMatch = () => screen.queryByText('No request matches these filters');

  it('"Failed" reads on until the 40 old failures are found, and never says nothing matches', async () => {
    const h = renderLogs(<LogsScreen />, { logs: olderFailures() });
    await items();
    expect(radio(/^Failed 0$/)).toBeInTheDocument(); // of the 100 read so far
    // the deeper read is slow: what the screen says while it waits is what matters
    const read = h.client.listLogs.getMockImplementation()!;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    h.client.listLogs.mockImplementation(async (q) => {
      if (q?.limit === 1000) await gate;
      return read(q);
    });
    await userEvent.click(radio(/^Failed/));
    expect(noMatch()).toBeNull();
    expect(await screen.findByText('Reading older requests for these filters')).toBeInTheDocument();
    expect(noMatch()).toBeNull();
    open();
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1000 })),
    );
    await waitFor(() => expect(count()).toBe('Requests shown: 40 of 300'));
    expect(noMatch()).toBeNull();
    expect(radio(/^Failed 40$/)).toBeInTheDocument();
    expect(radio(/^All 300$/)).toBeInTheDocument();
    expect(await items()).not.toHaveLength(0);
  });

  it('a search for an old target does the same', async () => {
    renderLogs(<LogsScreen />, { logs: olderFailures() });
    await items();
    await userEvent.type(screen.getByRole('searchbox'), 'bad/m');
    expect(noMatch()).toBeNull();
    await waitFor(() => expect(count()).toBe('Requests shown: 40 of 300'));
    expect(noMatch()).toBeNull();
  });

  it('a filter that leaves fewer than a page of matches keeps reading', async () => {
    const h = renderLogs(<LogsScreen />, {
      logs: many(300, (i) => ({ status: i % 2 ? 500 : 200 })),
    });
    await items();
    await userEvent.click(radio(/^Failed/));
    // 50 of the first 100 is fewer than a page of matches, so it reads on
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1000 })),
    );
    await waitFor(() => expect(count()).toBe('Requests shown: 150 of 300'));
  });

  it('a filter that the first page already fills with matches does not read more', async () => {
    const h = renderLogs(<LogsScreen />, { logs: olderFailures() });
    await items();
    await userEvent.click(radio(/^Served/));
    await waitFor(() => expect(count()).toBe('Requests shown: 100'));
    await act(async () => undefined);
    const deep = h.client.listLogs.mock.calls.filter(([q]) => q?.limit === 1000);
    expect(deep).toHaveLength(0);
    expect(document.querySelector('.logs-cover')?.textContent).toMatch(/newest 100 requests/);
  });

  it('after the filter is cleared the list is read at one page again, and a later filter starts from one page', async () => {
    const h = renderLogs(<LogsScreen />, { logs: olderFailures() });
    await items();
    const deepReads = () => h.client.listLogs.mock.calls.filter(([q]) => q?.limit === 1000).length;
    await userEvent.click(radio(/^Failed/));
    await waitFor(() => expect(count()).toBe('Requests shown: 40 of 300'));
    const before = deepReads();
    expect(before).toBeGreaterThan(0);
    await userEvent.click(radio(/^All/));
    await waitFor(() =>
      expect(h.client.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100 })),
    );
    await waitFor(() => expect(held()).toBe(100));
    // no read of a thousand rows for a list nobody filtered
    expect(deepReads()).toBe(before);
    // a filter the first page fills is not given the deep read the last one needed
    await userEvent.click(radio(/^Served/));
    await act(async () => undefined);
    await waitFor(() => expect(count()).toBe('Requests shown: 100'));
    expect(deepReads()).toBe(before);
  });

  it('when the whole log was read and nothing matches, it says so plainly', async () => {
    renderLogs(<LogsScreen />, { logs: many(300) });
    await items();
    await userEvent.click(radio(/^Failed/));
    await screen.findByText('No request matches these filters');
    expect(screen.queryByText(/Reading older requests/)).toBeNull();
  });

  it('when the relay stops at its limit, it says how far it looked, not "no request matches"', async () => {
    renderLogs(<LogsScreen />, { logs: many(1200) });
    await items();
    await userEvent.click(radio(/^Failed/));
    await screen.findByText('No match in the newest 1,000 requests');
    expect(noMatch()).toBeNull();
    expect(screen.getByText(/Failed requests only/, { selector: '.fr-empty *' })).toBeTruthy();
  });

  it('says what the counts cover while older requests are not loaded', async () => {
    renderLogs(<LogsScreen />, { logs: many(300) });
    await items();
    const cover = () => document.querySelector('.logs-cover')?.textContent ?? '';
    expect(cover()).toBe(
      'Counts cover the newest 100 requests read so far. Older ones are not loaded.',
    );
    expect(cover()).not.toMatch(/Requests shown/);
    expect(document.querySelector('.logs-count')?.textContent).toBe('Requests shown: 100');
    await userEvent.click(screen.getByRole('button', { name: 'Load older requests' }));
    await waitFor(() =>
      expect(cover()).toBe(
        'Counts cover the newest 300 requests read so far. Older ones are not loaded.',
      ),
    );
  });

  it('says so when the counts are at the relay limit, and not at all once the whole log is read', async () => {
    const big = renderLogs(<LogsScreen />, { logs: many(1000), ignoreLimit: true });
    await items();
    await waitFor(() =>
      expect(document.querySelector('.logs-cover')?.textContent).toBe(
        'Counts cover the newest 1,000 requests, the most Relay returns at once.',
      ),
    );
    big.unmount();
    renderLogs(<LogsScreen />, { logs: many(30) });
    await items();
    expect(document.querySelector('.logs-cover')).toBeNull();
  });

  it('the notes about older requests no longer say that every filter reaches them', async () => {
    renderLogs(<LogsScreen />, { logs: many(1000), ignoreLimit: true });
    await items();
    const note = await screen.findByText(/Relay returns at most 1,000 at a time/);
    expect(note.textContent).not.toMatch(/Narrow with the filters/);
    expect(note.textContent).toMatch(/route/i);
    expect(note.textContent).toMatch(/Failed requests only/);
    expect(note.textContent).toMatch(/only cover what is loaded/);
  });

  it('a read that fails while the filters match nothing still offers to read again (review M7)', async () => {
    const h = renderLogs(<LogsScreen />, { logs: many(300) });
    await items();
    await userEvent.click(radio(/^Failed/));
    await screen.findByText('No request matches these filters');
    h.client.listLogs.mockImplementationOnce(async () => {
      throw new Error('secret-ish upstream text');
    });
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await screen.findByText('The log could not be updated');
    expect(noMatch()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Read the log again' }));
    await waitFor(() => expect(screen.queryByText('The log could not be updated')).toBeNull());
    expect(document.body.textContent).not.toContain('secret-ish');
  });
});
