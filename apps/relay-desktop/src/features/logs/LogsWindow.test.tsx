// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import i18n from '../../i18n';
import { LogsScreen } from './LogsScreen';
import { completed, log, many, renderLogs } from './testkit';
import { DEFAULT_ROW_H, MAX_WINDOW_ROWS } from './window';

/** jsdom has no layout: say where the list is on the page and how tall the viewport is. */
const LIST_AT = 300;
const page = { scrollY: 0 };

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await i18n.changeLanguage('en');
  page.scrollY = 0;
  Object.defineProperty(window, 'scrollY', {
    get: () => page.scrollY,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true, writable: true });
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('logs-list')
      ? ({ top: LIST_AT - page.scrollY, height: 0 } as DOMRect)
      : real.call(this);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).scrollY;
});

const list = () => screen.getByRole('list', { name: 'Requests, newest first' });
const items = () => within(list()).getAllByRole('listitem');
const idOf = (li: HTMLElement) =>
  (li.querySelector('[data-log-id]') as HTMLElement).dataset.logId as string;
const ids = () => items().map(idOf);
const buttonOf = (id: string) =>
  [...list().querySelectorAll<HTMLElement>('[data-log-id]')].find((b) => b.dataset.logId === id);
/** Scroll so that row `i` is the first visible one. */
const scrollToRow = (i: number) => {
  page.scrollY = LIST_AT + i * DEFAULT_ROW_H;
  fireEvent.scroll(window);
};
/** Rows are newest first: row i of n has id r(n - i). */
const idAt = (n: number, i: number) => `r${n - i}`;
const fresh = (id: string, over = {}) => log(id, { received_at: '2026-12-21T00:00:00Z', ...over });

async function mount(n: number, o: Parameters<typeof renderLogs>[1] = {}) {
  const h = renderLogs(<LogsScreen />, { logs: many(n), ignoreLimit: true, ...o });
  await screen.findByRole('list', { name: 'Requests, newest first' });
  return h;
}

describe('LogsScreen window', () => {
  it('renders at most ~40 rows of 2000', async () => {
    await mount(2000);
    const n = items().length;
    expect(n).toBeGreaterThan(5);
    expect(n).toBeLessThanOrEqual(40);
    expect(screen.getByText('Requests shown: 2,000')).toBeInTheDocument();
    expect(document.querySelectorAll('.log-row').length).toBe(n);
  });

  it('rows expose posinset and setsize, and the numbers follow the window', async () => {
    await mount(2000);
    const first = items()[0] as HTMLElement;
    expect(first).toHaveAttribute('aria-posinset', '1');
    expect(first).toHaveAttribute('aria-setsize', '2000');
    act(() => scrollToRow(1000));
    const li = items().find((x) => idOf(x) === idAt(2000, 1000)) as HTMLElement;
    expect(li).toHaveAttribute('aria-posinset', '1001');
    expect(li).toHaveAttribute('aria-setsize', '2000');
    // every rendered row says where it is: a reader is never left guessing
    for (const x of items()) expect(x.getAttribute('aria-posinset')).toMatch(/^\d+$/);
  });

  it('shows the rows at the scroll position and drops the ones left behind', async () => {
    await mount(2000);
    expect(ids()).toContain('r2000');
    act(() => scrollToRow(1000));
    expect(ids()).toContain(idAt(2000, 1000));
    expect(ids()).not.toContain(idAt(2000, 1)); // left behind
    expect(ids()).not.toContain(idAt(2000, 900));
    expect(items().length).toBeLessThanOrEqual(41); // the window, and the tab stop (row 0)
    act(() => scrollToRow(1999));
    expect(ids()).toContain('r1');
  });

  it('lays rows out by index, so a window that moves does not move the rows', async () => {
    await mount(2000);
    act(() => scrollToRow(700));
    const li = items().find((x) => idOf(x) === idAt(2000, 700)) as HTMLElement;
    expect(li.style.getPropertyValue('--i')).toBe('700');
    const ol = list() as HTMLElement;
    expect(ol.style.getPropertyValue('--n')).toBe('2000');
  });

  it('keeps the focused row rendered when it scrolls out of the window', async () => {
    await mount(2000);
    const b = buttonOf('r2000') as HTMLElement;
    act(() => b.focus());
    expect(b).toHaveFocus();
    act(() => scrollToRow(1200));
    expect(buttonOf('r2000')).toBe(b); // the very same node, not a copy
    expect(b).toHaveFocus();
    expect(items().length).toBeLessThanOrEqual(41); // the window plus that one row
  });

  it('a row that is the list\u2019s tab stop stays rendered, so Tab can always reach the list', async () => {
    await mount(2000);
    act(() => scrollToRow(1500));
    const stops = within(list())
      .getAllByRole('button')
      .filter((x) => x.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect(items().length).toBeLessThanOrEqual(41);
  });

  it('End moves to the last row and renders it', async () => {
    await mount(2000);
    const user = userEvent.setup();
    act(() => (buttonOf('r2000') as HTMLElement).focus());
    await user.keyboard('{End}');
    const last = buttonOf('r1') as HTMLElement;
    expect(last).toBeDefined();
    expect(last).toHaveFocus();
    expect(last.closest('li')).toHaveAttribute('aria-posinset', '2000');
    expect(items().length).toBeLessThanOrEqual(41);
  });

  it('Home, PageDown, PageUp and the arrows move by row, even from a row scrolled far away', async () => {
    await mount(2000);
    const user = userEvent.setup();
    act(() => (buttonOf('r2000') as HTMLElement).focus());
    act(() => scrollToRow(1500)); // the focused row is now far outside the window
    await user.keyboard('{ArrowDown}');
    expect(buttonOf('r1999')).toHaveFocus(); // row 1, not "the row that is on screen"
    await user.keyboard('{PageDown}');
    expect(buttonOf(idAt(2000, 1 + 13))).toHaveFocus(); // 14 rows fit in 800px: a page less one
    await user.keyboard('{PageUp}');
    expect(buttonOf('r1999')).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(buttonOf('r2000')).toHaveFocus();
    await user.keyboard('{ArrowUp}'); // at the top: stays
    expect(buttonOf('r2000')).toHaveFocus();
    await user.keyboard('{End}{Home}');
    expect(buttonOf('r2000')).toHaveFocus();
    expect(items().length).toBeLessThanOrEqual(41);
  });

  it('PageDown and PageUp move by what the screen holds, less one row (review M5)', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 56 * 30, configurable: true });
    await mount(500);
    const user = userEvent.setup();
    act(() => (buttonOf('r500') as HTMLElement).focus());
    await user.keyboard('{PageDown}');
    expect(buttonOf(idAt(500, 29))).toHaveFocus(); // 30 rows fit: 29, so the last one seen stays in view
    await user.keyboard('{PageDown}');
    expect(buttonOf(idAt(500, 58))).toHaveFocus();
    await user.keyboard('{PageUp}');
    expect(buttonOf(idAt(500, 29))).toHaveFocus();
  });

  it('a screen too short for two rows still moves by one (review M5)', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 40, configurable: true });
    await mount(50);
    const user = userEvent.setup();
    act(() => (buttonOf('r50') as HTMLElement).focus());
    await user.keyboard('{PageDown}');
    expect(buttonOf('r49')).toHaveFocus();
  });

  it('crossing the narrow-layout breakpoint keeps the reader on the same request (review M4)', async () => {
    await mount(2000);
    act(() => scrollToRow(350));
    const reading = page.scrollY;
    const spy = vi.spyOn(window, 'scrollTo').mockImplementation(((arg: ScrollToOptions) => {
      page.scrollY = arg.top ?? 0;
      fireEvent.scroll(window);
    }) as typeof window.scrollTo);
    // the list's rows get taller (56px to 80px) when its container narrows
    list().style.setProperty('--log-row-h', '80px');
    act(() => {
      fireEvent(window, new Event('resize'));
    });
    await waitFor(() => expect(spy).toHaveBeenCalled());
    // row 350 was 350 * 56 below the list's top; it is now 350 * 80 below it
    expect(page.scrollY).toBe(LIST_AT + 350 * 80);
    expect(page.scrollY).not.toBe(reading);
    // and the row the reader had on top is still the first on screen
    await waitFor(() => expect(ids()).toContain(idAt(2000, 350)));
    const first = items().find((li) => li.getAttribute('aria-posinset') === '351');
    expect(first).toBeDefined();
  });

  it('back at the top the breakpoint moves nothing (the tail is live there)', async () => {
    await mount(2000);
    const spy = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    list().style.setProperty('--log-row-h', '80px');
    act(() => {
      fireEvent(window, new Event('resize'));
    });
    await act(async () => undefined);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a focused row that a filter takes away does not keep the tail held (review L5)', async () => {
    await mount(300);
    const kind = () => document.querySelector('.logs-live')?.getAttribute('data-kind');
    act(() => (buttonOf('r300') as HTMLElement).focus());
    await waitFor(() => expect(kind()).toBe('reading'));
    // no blur is sent for a row that leaves the page: the tail must let go by itself
    fireEvent.click(screen.getByRole('radio', { name: /^Failed/ }));
    await screen.findByText('No request matches these filters');
    await waitFor(() => expect(kind()).toBe('live'));
  });

  it('a move by keyboard is asked of the row once: focus that leaves is not pulled back', async () => {
    await mount(300);
    const user = userEvent.setup();
    act(() => (buttonOf('r300') as HTMLElement).focus());
    await user.keyboard('{End}');
    expect(buttonOf('r1')).toHaveFocus();
    const search = screen.getByRole('searchbox', { name: 'Search' });
    await user.click(search);
    await user.type(search, 'r'); // renders the list again, more than once
    expect(search).toHaveFocus();
  });

  it('a move off the window renders the target before it takes focus', async () => {
    await mount(2000);
    const user = userEvent.setup();
    act(() => (buttonOf('r2000') as HTMLElement).focus());
    await user.keyboard('{End}');
    // the row that had focus is still there only as the pinned one; the target is rendered
    expect(ids()).toContain('r1');
    expect(document.activeElement).toBe(buttonOf('r1'));
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: 'Request details' })).toBeInTheDocument();
  });

  it('new rows do not shift the window while reading', async () => {
    const h = await mount(2000);
    act(() => scrollToRow(600));
    const before = ids();
    const html = items().map((li) => li.outerHTML);
    for (let i = 0; i < 5; i++) h.emit(completed(fresh(`new${i}`, { route: `brand-${i}` }), i));
    await screen.findByRole('button', { name: 'Show new requests (5)' });
    expect(ids()).toEqual(before);
    expect(items().map((li) => li.outerHTML)).toEqual(html);
    expect(screen.getByText('Requests shown: 2,000')).toBeInTheDocument();
  });

  it('"Show new requests" brings them in at the top once the page is back there', async () => {
    const h = await mount(300);
    act(() => scrollToRow(200));
    h.emit(completed(fresh('new1', { route: 'brand-new' })));
    const btn = await screen.findByRole('button', { name: 'Show new requests (1)' });
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {
      page.scrollY = 0;
      fireEvent.scroll(window);
    });
    await userEvent.click(btn);
    await waitFor(() => expect(ids()[0]).toBe('new1'));
    expect(items()[0]).toHaveAttribute('aria-posinset', '1');
    expect(items()[0]).toHaveAttribute('aria-setsize', '301');
  });

  it('a row keeps focus when rows are prepended', async () => {
    const h = await mount(300);
    const b = buttonOf(idAt(300, 3)) as HTMLElement;
    act(() => b.focus());
    expect(b.closest('li')).toHaveAttribute('aria-posinset', '4');
    // a re-read brings three rows newer than everything
    const newer = [3, 2, 1].map((k) =>
      log(`n${k}`, { received_at: new Date(Date.UTC(2026, 11, 21, 0, 0, k)).toISOString() }),
    );
    h.client.listLogs.mockResolvedValue({ requests: [...newer, ...many(300)] });
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(b.closest('li')).toHaveAttribute('aria-posinset', '7'));
    expect(buttonOf(idAt(300, 3))).toBe(b);
    expect(b).toHaveFocus();
    expect(b.closest('li')).toHaveAttribute('aria-setsize', '303');
  });

  it('a row keeps focus when the window slides past it and back', async () => {
    await mount(2000);
    const b = buttonOf(idAt(2000, 10)) as HTMLElement;
    act(() => b.focus());
    act(() => scrollToRow(900));
    expect(buttonOf(idAt(2000, 10))).toBe(b); // pinned while away
    act(() => scrollToRow(0));
    expect(buttonOf(idAt(2000, 10))).toBe(b);
    expect(b).toHaveFocus();
  });

  it('when the focused row leaves the list (a filter), the window falls back to the top', async () => {
    await mount(2000);
    act(() => (buttonOf('r2000') as HTMLElement).focus());
    act(() => scrollToRow(1000));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await screen.findByText('No request matches these filters');
    expect(screen.queryByRole('list', { name: 'Requests, newest first' })).toBeNull();
  });

  it('long names are truncated with a title and full in the detail', async () => {
    const route = `route-${'long-'.repeat(60)}end`;
    const target = `provider/${'model-'.repeat(50)}end`;
    const row = log('rl', { route, target });
    const h = renderLogs(<LogsScreen />, { logs: [row] });
    await screen.findByRole('list', { name: 'Requests, newest first' });
    const r = list().querySelector('.log-row__route') as HTMLElement;
    const t = list().querySelector('.log-row__target') as HTMLElement;
    expect(r).toHaveAttribute('title', route);
    expect(t).toHaveAttribute('title', target);
    // the text is still whole in the DOM (the ellipsis is CSS), and the detail has all of it
    expect(r).toHaveTextContent(route);
    await userEvent.click(within(list()).getByRole('button'));
    const detail = await screen.findByRole('heading', { name: 'Request details' });
    const side = detail.closest('aside') as HTMLElement;
    await waitFor(() => expect(within(side).getByText(route)).toBeInTheDocument());
    expect(within(side).getAllByText(target).length).toBeGreaterThan(0);
    expect(h.path()).toBe('/logs/rl');
  });

  it('every part of a row that a narrow row can cut carries its whole text as a title', async () => {
    const bad = log('bad', {
      status: 503,
      class: 'all_targets_failed',
      target: '',
      attempts: [
        { seq: 1, target: 'a/m', key_name: 'k', class: 'rate_limited', duration_ms: 3 },
        { seq: 2, target: 'b/m', key_name: 'k', class: 'weird_new_class', duration_ms: 4 },
      ],
    });
    renderLogs(<LogsScreen />, { logs: [bad] });
    await screen.findByRole('list', { name: 'Requests, newest first' });
    const cells = [
      ...list().querySelectorAll<HTMLElement>(
        '.log-row__route, .log-row__target, .log-row__why > *',
      ),
    ];
    expect(cells.length).toBeGreaterThanOrEqual(4); // route, "none reached", class, trail
    for (const c of cells) expect(c).toHaveAttribute('title', c.textContent ?? '');
  });

  it('server text in a row stays text, in the title as well', async () => {
    const evil = log('x', { route: '"><img src=x onerror=alert(1)>', target: '<b>t</b>' });
    renderLogs(<LogsScreen />, { logs: [evil] });
    await screen.findByRole('list', { name: 'Requests, newest first' });
    expect(document.querySelector('img, b')).toBeNull();
    expect(list().querySelector('.log-row__route')).toHaveAttribute('title', evil.route);
  });
});

describe('LogsScreen window: bounds with large inputs', () => {
  it('a burst of 5,000 live events leaves 2,000 rows held and a small DOM', async () => {
    const h = await mount(10);
    const burst = Array.from({ length: 5000 }, (_, i) =>
      completed(
        fresh(`b${i}`, { received_at: new Date(Date.UTC(2026, 11, 21, 1, 0, 0, i)).toISOString() }),
        i,
      ),
    );
    for (const e of burst) h.emit(e);
    await waitFor(() => expect(screen.getByText('Requests shown: 2,000')).toBeInTheDocument(), {
      timeout: 20_000,
    });
    expect(items().length).toBeLessThanOrEqual(40);
    expect(document.querySelectorAll('.log-row').length).toBeLessThanOrEqual(40);
  }, 30_000);

  it('an enormous viewport cannot make it render the whole list', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 10_000_000, configurable: true });
    await mount(2000);
    expect(items().length).toBeLessThanOrEqual(MAX_WINDOW_ROWS + 1);
    expect(document.querySelectorAll('.log-row').length).toBeLessThanOrEqual(MAX_WINDOW_ROWS + 1);
  });

  it('a late page of an old filter is ignored, and one that lands after unmount does nothing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const all = many(1000, (i) => (i % 2 ? { status: 500 } : {}));
    const h = renderLogs(<LogsScreen />, { logs: all, ignoreLimit: false });
    await screen.findByRole('list', { name: 'Requests, newest first' });
    let late: () => void = () => undefined;
    h.client.listLogs.mockImplementationOnce(
      (q?: { limit?: number }) =>
        new Promise((res) => {
          late = () => res({ requests: all.slice(0, q?.limit ?? 100) });
        }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Load older requests' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Failed requests only' }));
    await waitFor(() => {
      const rows = items();
      expect(rows.length).toBeGreaterThan(0);
      for (const li of rows) expect(li.querySelector('[data-kind="failed"]')).not.toBeNull();
    });
    expect(screen.getByText('Requests shown: 100')).toBeInTheDocument();
    await act(async () => late()); // the 300-row page of the old filter lands now
    await act(async () => undefined);
    expect(screen.getByText('Requests shown: 100')).toBeInTheDocument(); // not 300, not mixed
    for (const li of items()) expect(li.querySelector('[data-kind="failed"]')).not.toBeNull();
    h.unmount();
    await act(async () => late());
    expect(errors).not.toHaveBeenCalled();
  });
});
