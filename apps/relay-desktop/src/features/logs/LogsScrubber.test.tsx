// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import i18n from '../../i18n';
import { LogsScreen } from './LogsScreen';
import { log, many, renderLogs } from './testkit';
import { DEFAULT_ROW_H } from './window';

/** jsdom has no layout: say where the list is on the page and how tall the viewport is. */
const LIST_AT = 300;
const VIEW_H = 800;
/** A Page key moves by what fits on the screen, less one row of context. */
const PAGE = Math.floor(VIEW_H / DEFAULT_ROW_H) - 1;
const page = { scrollY: 0 };

const scrollSpy = vi.fn();
beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await i18n.changeLanguage('en');
  page.scrollY = 0;
  scrollSpy.mockClear();
  Object.defineProperty(window, 'scrollY', { get: () => page.scrollY, configurable: true });
  Object.defineProperty(window, 'innerHeight', {
    value: VIEW_H,
    configurable: true,
    writable: true,
  });
  const to = (y: number) => {
    page.scrollY = Math.max(0, y);
    fireEvent.scroll(window);
  };
  vi.spyOn(window, 'scrollTo').mockImplementation(((a: unknown, b?: number) => {
    const y = typeof a === 'object' && a !== null ? (a as { top: number }).top : b;
    scrollSpy('to', y);
    to(y as number);
  }) as typeof window.scrollTo);
  vi.spyOn(window, 'scrollBy').mockImplementation(((a: unknown, b?: number) => {
    const dy = typeof a === 'object' && a !== null ? (a as { top: number }).top : b;
    scrollSpy('by', dy);
    to(page.scrollY + (dy as number));
  }) as typeof window.scrollBy);
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('logs-scrub')) return { top: 100, height: 400 } as DOMRect;
    return this.classList.contains('logs-list')
      ? ({ top: LIST_AT - page.scrollY, height: 0 } as DOMRect)
      : real.call(this);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).scrollY;
});

const slider = () => screen.getByRole('slider', { name: 'Position in the request log' });
const list = () => screen.getByRole('list', { name: 'Requests, newest first' });
const idOf = (li: HTMLElement) =>
  (li.querySelector('[data-log-id]') as HTMLElement).dataset.logId as string;
const fresh = (id: string, over = {}) => log(id, { received_at: '2026-12-21T00:00:00Z', ...over });

async function mount(n: number, o: Parameters<typeof renderLogs>[1] = {}) {
  const h = renderLogs(<LogsScreen />, { logs: many(n), ignoreLimit: true, ...o });
  await screen.findByRole('list', { name: 'Requests, newest first' });
  return h;
}

describe('the scrubber (the tape at the edge of the list)', () => {
  it('is a vertical slider with a value text that says where the reader is in the whole list', async () => {
    await mount(1980);
    const s = slider();
    expect(s).toHaveAttribute('aria-orientation', 'vertical');
    expect(s).toHaveAttribute('aria-valuemin', '1');
    expect(s).toHaveAttribute('aria-valuemax', '1980');
    expect(s).toHaveAttribute('aria-valuenow', '1');
    expect(s).toHaveAttribute('aria-valuetext', 'Near request 1 of 1,980');
    expect(s).toHaveAttribute('tabindex', '0');
    act(() => {
      page.scrollY = LIST_AT + 411 * DEFAULT_ROW_H;
      fireEvent.scroll(window);
    });
    expect(slider()).toHaveAttribute('aria-valuenow', '412');
    expect(slider()).toHaveAttribute('aria-valuetext', 'Near request 412 of 1,980');
  });

  it('the value text is in Japanese too', async () => {
    await i18n.changeLanguage('ja');
    renderLogs(<LogsScreen />, { logs: many(1980), ignoreLimit: true });
    const s = await screen.findByRole('slider');
    expect(s).toHaveAttribute('aria-valuetext', '全 1,980 件中 1 件目付近');
    await i18n.changeLanguage('en');
  });

  it('arrow keys move the window by a row, Page keys by a screen, Home and End to the ends', async () => {
    await mount(500);
    act(() => slider().focus());
    await userEvent.keyboard('{ArrowDown}');
    expect(scrollSpy).toHaveBeenLastCalledWith('to', LIST_AT + 1 * DEFAULT_ROW_H);
    expect(slider()).toHaveAttribute('aria-valuenow', '2');
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    expect(slider()).toHaveAttribute('aria-valuenow', '4');
    await userEvent.keyboard('{ArrowUp}');
    expect(slider()).toHaveAttribute('aria-valuenow', '3');
    await userEvent.keyboard('{PageDown}');
    expect(slider()).toHaveAttribute('aria-valuenow', String(3 + PAGE));
    await userEvent.keyboard('{PageUp}');
    expect(slider()).toHaveAttribute('aria-valuenow', '3');
    await userEvent.keyboard('{End}');
    const last = Number(slider().getAttribute('aria-valuenow'));
    expect(last).toBeGreaterThan(450);
    // the last row is on screen: the window never runs past the list
    const rows = within(list()).getAllByRole('listitem');
    expect(rows.map(idOf)).toContain('r1');
    await userEvent.keyboard('{Home}');
    expect(slider()).toHaveAttribute('aria-valuenow', '1');
    expect(scrollSpy).toHaveBeenLastCalledWith('to', 0); // the top of the page, so the tail goes live again
    expect(slider()).toHaveFocus(); // the keys do not steal focus
  });

  it('End puts the last screenful on screen: the first row of it, not the last row', async () => {
    await mount(500);
    act(() => slider().focus());
    await userEvent.keyboard('{End}');
    expect(slider()).toHaveAttribute(
      'aria-valuenow',
      String(500 - Math.floor(VIEW_H / DEFAULT_ROW_H) + 1),
    );
  });

  it("its keys are the slider's own: the page does not also scroll, other keys are left alone", async () => {
    await mount(500);
    act(() => slider().focus());
    for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'])
      expect(fireEvent.keyDown(slider(), { key }), key).toBe(false); // default prevented
    expect(fireEvent.keyDown(slider(), { key: 'a' })).toBe(true);
    expect(fireEvent.keyDown(slider(), { key: 'Tab' })).toBe(true);
  });

  it('pressing the tape with the main button goes there; another button or a hover does not', async () => {
    await mount(500);
    const box = () => slider();
    scrollSpy.mockClear();
    fireEvent.pointerMove(box(), { clientY: 300, pointerId: 1 });
    expect(scrollSpy).not.toHaveBeenCalled(); // a hover is not a drag
    fireEvent.pointerDown(box(), { clientY: 300, button: 2, pointerId: 1 });
    expect(scrollSpy).not.toHaveBeenCalled(); // a context menu is not a seek
    fireEvent.pointerDown(box(), { clientY: 300, button: 0, pointerId: 1 });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    const at = Number(slider().getAttribute('aria-valuenow'));
    expect(at).toBeGreaterThan(200);
    expect(at).toBeLessThan(300);
    // dragging follows, and letting go ends it
    fireEvent.pointerMove(box(), { clientY: 500, pointerId: 1 });
    expect(Number(slider().getAttribute('aria-valuenow'))).toBeGreaterThan(400);
    fireEvent.pointerUp(box(), { pointerId: 1 });
    scrollSpy.mockClear();
    fireEvent.pointerMove(box(), { clientY: 200, pointerId: 1 });
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it('draws the ruler: a served request a short mark, a fallback a middle one, a failure the full width', async () => {
    await mount(3, {
      logs: [
        log('a', { status: 503, received_at: '2026-12-21T00:00:03Z' }),
        log('b', {
          received_at: '2026-12-21T00:00:02Z',
          attempts: [
            { seq: 1, target: 'a/m', key_name: 'k', class: 'rate_limited', duration_ms: 1 },
            { seq: 2, target: 'b/m', key_name: 'k', duration_ms: 1 },
          ],
        }),
        log('c', { received_at: '2026-12-21T00:00:01Z' }),
      ],
    });
    const d = (k: string) => slider().querySelector(`[data-kind="${k}"]`)?.getAttribute('d');
    expect(d('failed')).toMatch(/^M0 [\d.]+h10v/);
    expect(d('fallback')).toMatch(/^M4 [\d.]+h6v/);
    expect(d('ok')).toMatch(/^M7 [\d.]+h3v/);
  });

  it('a short window is never a hairline: the frame is at least 6px tall', async () => {
    await mount(2000);
    const rect = slider().querySelector('rect') as SVGRectElement;
    expect(Number(rect.getAttribute('height'))).toBe(6 - 1.5);
  });

  it('leaves air between the ticks when they are as close as they go', async () => {
    await mount(2000);
    // 3px a tick: two of ink, one of air
    expect(slider().querySelector('[data-kind="ok"]')?.getAttribute('d')).toMatch(
      /h3v2(\.\d+)?h-3z/,
    );
  });

  it('keeps the frame inside the tape at the end of a long list', async () => {
    await mount(2000);
    act(() => slider().focus());
    await userEvent.keyboard('{End}');
    const svg = slider().querySelector('svg') as SVGElement;
    const rect = svg.querySelector('rect') as SVGRectElement;
    const band = Number(svg.getAttribute('height'));
    expect(
      Number(rect.getAttribute('y')) + Number(rect.getAttribute('height')) + 0.75,
    ).toBeLessThanOrEqual(band);
  });

  it('the tape is as tall as the list when the list is short, not as the screen', async () => {
    await mount(3);
    expect(slider().querySelector('svg')).toHaveAttribute('height', String(3 * DEFAULT_ROW_H));
  });

  it('the rows follow the slider: what it names is what is on screen', async () => {
    await mount(2000);
    act(() => slider().focus());
    await userEvent.keyboard('{End}');
    expect(within(list()).getAllByRole('listitem').map(idOf)).toContain('r1');
    await userEvent.keyboard('{Home}');
    expect(within(list()).getAllByRole('listitem').map(idOf)).toContain('r2000');
  });

  it('the arrows do nothing at the ends (no scroll past the list)', async () => {
    await mount(500);
    act(() => slider().focus());
    await userEvent.keyboard('{ArrowUp}');
    expect(slider()).toHaveAttribute('aria-valuenow', '1');
    await userEvent.keyboard('{End}{ArrowDown}{ArrowDown}');
    const at = Number(slider().getAttribute('aria-valuenow'));
    await userEvent.keyboard('{ArrowDown}');
    expect(Number(slider().getAttribute('aria-valuenow'))).toBe(at);
  });

  it('has one tick per row when there are few rows, in the three kinds the list uses', async () => {
    const rows = many(10, (i) =>
      i % 5 === 0
        ? { status: 503 }
        : i % 3 === 0
          ? {
              attempts: [
                { seq: 1, target: 'a/m', key_name: 'k', class: 'rate_limited', duration_ms: 1 },
                { seq: 2, target: 'b/m', key_name: 'k', duration_ms: 1 },
              ],
            }
          : {},
    );
    await mount(10, { logs: rows });
    const svg = slider().querySelector('svg') as SVGElement;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    const n = (k: string) =>
      Number(svg.querySelector(`[data-kind="${k}"]`)?.getAttribute('data-ticks'));
    expect([n('failed'), n('fallback'), n('ok')]).toEqual([2, 3, 5]);
  });

  it('shows the marks of the rows that pass the filters, not of every row', async () => {
    await mount(10, { logs: many(10, (i) => (i % 2 ? { status: 500 } : {})) });
    await userEvent.click(screen.getByRole('radio', { name: /^Failed/ }));
    const svg = slider().querySelector('svg') as SVGElement;
    expect(svg.querySelector('[data-kind="failed"]')).toHaveAttribute('data-ticks', '5');
    expect(svg.querySelector('[data-kind="ok"]')).toHaveAttribute('data-ticks', '0');
    expect(slider()).toHaveAttribute('aria-valuemax', '5');
  });

  it('is not there when there is nothing to place', async () => {
    renderLogs(<LogsScreen />, { logs: [] });
    await screen.findByText('No requests logged yet');
    expect(screen.queryByRole('slider')).toBeNull();
  });

  it('never says more than the list has, however tall the screen', async () => {
    Object.defineProperty(window, 'innerHeight', { value: 50_000, configurable: true });
    await mount(40);
    const svg = slider().querySelector('svg') as SVGElement;
    const total = ['ok', 'fallback', 'failed']
      .map((k) => Number(svg.querySelector(`[data-kind="${k}"]`)?.getAttribute('data-ticks')))
      .reduce((a, b) => a + b, 0);
    expect(total).toBe(40);
  });
});

describe('rows that arrive from a resync while reading', () => {
  it.each([
    ['target', 'Target', 'y/m'],
    ['route', 'Route', 'ry'],
  ])(
    'a new %s filter that keeps the row being read does not scroll to it',
    async (_k, label, value) => {
      await mount(60, {
        logs: many(60, (i) => ({ route: i > 50 ? 'rx' : 'ry', target: i > 50 ? 'x/m' : 'y/m' })),
      });
      act(() => {
        page.scrollY = LIST_AT + 20 * DEFAULT_ROW_H;
        fireEvent.scroll(window);
      });
      await userEvent.selectOptions(screen.getByRole('combobox', { name: label }), value);
      await waitFor(() => expect(slider()).toHaveAttribute('aria-valuemax', '50'));
      expect(scrollSpy).not.toHaveBeenCalledWith('by', expect.anything());
    },
  );

  it('scroll to keep the row being read where it was', async () => {
    const h = await mount(60);
    const readingAt = 20;
    act(() => {
      page.scrollY = LIST_AT + readingAt * DEFAULT_ROW_H;
      fireEvent.scroll(window);
    });
    const before = page.scrollY;
    // the relay now knows three requests more, newer than everything the screen holds
    const extra = [
      fresh('n3', { received_at: '2026-12-21T00:00:03Z' }),
      fresh('n2', { received_at: '2026-12-21T00:00:02Z' }),
      fresh('n1', { received_at: '2026-12-21T00:00:01Z' }),
    ];
    h.client.listLogs.mockImplementation(async () => ({ requests: [...extra, ...many(60)] }));
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(slider()).toHaveAttribute('aria-valuemax', '63'));
    expect(scrollSpy).toHaveBeenCalledWith('by', 3 * DEFAULT_ROW_H);
    expect(page.scrollY).toBe(before + 3 * DEFAULT_ROW_H);
    // the reader is still on the same request
    const top = within(list())
      .getAllByRole('listitem')
      .find((li) => li.dataset.index === String(readingAt + 3));
    expect(idOf(top as HTMLElement)).toBe(`r${60 - readingAt}`);
  });

  it('do not move the page when the reader is at the top (the tail is live there)', async () => {
    const h = await mount(60);
    h.client.listLogs.mockImplementation(async () => ({
      requests: [fresh('n1', { received_at: '2026-12-21T00:00:01Z' }), ...many(60)],
    }));
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(slider()).toHaveAttribute('aria-valuemax', '61'));
    expect(scrollSpy).not.toHaveBeenCalledWith('by', expect.anything());
    expect(page.scrollY).toBe(0);
  });

  it('do not move the page when a filter replaced the rows (no row to keep)', async () => {
    await mount(60, { logs: many(60, (i) => ({ route: i % 2 ? 'a' : 'b' })) });
    act(() => {
      page.scrollY = LIST_AT + 20 * DEFAULT_ROW_H;
      fireEvent.scroll(window);
    });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Route' }), 'a');
    await waitFor(() => expect(slider()).toHaveAttribute('aria-valuemax', '30'));
    expect(scrollSpy).not.toHaveBeenCalledWith('by', expect.anything());
  });
});
