// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IMMEDIATE,
  __setAnnouncerForTest,
  createAnnouncer,
  currentAnnouncer,
} from '../../app/live/announcer';
import i18n from '../../i18n';
import { TickStrip } from './TickStrip';
import { completed, log, renderDash } from './testkit';
import { TICK_CAP } from './useRecentRequests';

const at = (n: number) => new Date(Date.UTC(2026, 11, 20, 9, 0, 0) + n * 1000).toISOString();
const many = (n: number) =>
  Array.from({ length: n }, (_, i) => log(`r${i}`, { received_at: at(i) }));

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await i18n.changeLanguage('en');
});

async function strip() {
  return screen.findByRole('list', { name: 'Recent requests, oldest first' });
}

describe('TickStrip', () => {
  it('adds a tick when a request.completed event arrives', async () => {
    const h = renderDash(<TickStrip />, { logs: many(3) });
    const list = await strip();
    expect(within(list).getAllByRole('button')).toHaveLength(3);
    h.emit(completed(log('new', { received_at: at(10) })));
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(4));
    // the newest is the last one (right)
    const names = within(list).getAllByRole('button');
    expect(names.at(-1)).toHaveAccessibleName(/route main/);
  });

  it('does not add a second tick when the same event is delivered again', async () => {
    const h = renderDash(<TickStrip />, { logs: many(2) });
    const list = await strip();
    const ev = completed(log('dup', { received_at: at(9) }));
    h.emit(ev);
    h.emit(ev);
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(3));
  });

  it('caps ticks at 120 and drops the oldest', async () => {
    const h = renderDash(<TickStrip />, { logs: many(TICK_CAP) });
    const list = await strip();
    expect(within(list).getAllByRole('button')).toHaveLength(TICK_CAP);
    h.emit(completed(log('newest', { received_at: at(500), route: 'fresh' })));
    await waitFor(() =>
      expect(within(list).getAllByRole('button').at(-1)).toHaveAccessibleName(/route fresh/),
    );
    expect(within(list).getAllByRole('button')).toHaveLength(TICK_CAP);
  });

  it('each tick has an accessible name with result and route, not only a color', async () => {
    renderDash(<TickStrip />, {
      logs: [
        log('a', { received_at: at(3) }),
        log('b', {
          received_at: at(2),
          status: 502,
          class: 'all_targets_failed',
          route: 'chat-fast',
        }),
        log('c', {
          received_at: at(1),
          attempts: [
            { seq: 1, target: 'x', key_name: 'k', duration_ms: 1, class: 'rate_limited' },
            { seq: 2, target: 'y', key_name: 'k', duration_ms: 1 },
          ],
        }),
      ],
    });
    const list = await strip();
    const [first, second, third] = within(list).getAllByRole('button');
    expect(first).toHaveAccessibleName('Served after a fallback, route main, groq/llama-3.3-70b');
    expect(second).toHaveAccessibleName('Failed with status 502, route chat-fast');
    expect(third).toHaveAccessibleName('Served, route main, groq/llama-3.3-70b');
  });

  it('shows a fork marker for fallback ticks and a cross for failures', async () => {
    const { container } = renderDash(<TickStrip />, {
      logs: [
        log('a', { received_at: at(3), status: 500 }),
        log('c', {
          received_at: at(1),
          attempts: [
            { seq: 1, target: 'x', key_name: 'k', duration_ms: 1, class: 'rate_limited' },
            { seq: 2, target: 'y', key_name: 'k', duration_ms: 1 },
          ],
        }),
      ],
    });
    await strip();
    const list = container.querySelector('.dash-ticks__list') as HTMLElement;
    expect(list.querySelector('svg[data-shape="fallback"]')).not.toBeNull();
    expect(list.querySelector('svg[data-shape="failed"]')).not.toBeNull();
  });

  it('moves along the ticks with the arrow keys (one tab stop) and describes the focused one', async () => {
    renderDash(<TickStrip />, {
      logs: [
        log('a', { received_at: at(3), route: 'third' }),
        log('b', { received_at: at(2), route: 'second' }),
        log('c', { received_at: at(1), route: 'first' }),
      ],
    });
    const list = await strip();
    const ticks = within(list).getAllByRole('button');
    expect(ticks.filter((b) => b.tabIndex === 0)).toHaveLength(1);
    await userEvent.tab();
    expect(ticks[2]).toHaveFocus(); // the newest
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(ticks[0]).toHaveFocus();
    expect(ticks[0]).toHaveAttribute('data-current', 'true');
    expect(screen.getByText('first', { selector: '.fr-mono' })).toBeInTheDocument();
    await userEvent.keyboard('{End}');
    expect(ticks[2]).toHaveFocus();
  });

  it('ArrowDown and ArrowUp move to the visually adjacent row when the strip wraps', async () => {
    renderDash(<TickStrip />, {
      logs: [
        log('a', { received_at: at(5), route: 'r5' }),
        log('b', { received_at: at(4), route: 'r4' }),
        log('c', { received_at: at(3), route: 'r3' }),
        log('d', { received_at: at(2), route: 'r2' }),
        log('e', { received_at: at(1), route: 'r1' }),
      ],
    });
    const list = await strip();
    const ticks = within(list).getAllByRole('button');
    // lay the five ticks out as 3 + 2 (jsdom has no layout: say where they are)
    const pos = (i: number) => ({ top: i < 3 ? 0 : 20, left: (i % 3) * 10 });
    const spies = ticks.flatMap((el, i) => {
      const li = el.parentElement as HTMLElement;
      return [
        vi.spyOn(li, 'offsetTop', 'get').mockReturnValue(pos(i).top),
        vi.spyOn(li, 'offsetLeft', 'get').mockReturnValue(pos(i).left),
        vi.spyOn(li, 'offsetWidth', 'get').mockReturnValue(10),
      ];
    });
    ticks[1]!.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(ticks[4]).toHaveFocus(); // column 1 of row 2 is index 4
    await userEvent.keyboard('{ArrowUp}');
    expect(ticks[1]).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(ticks[1]).toHaveFocus(); // first row: stays
    ticks[2]!.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(ticks[4]).toHaveFocus(); // short last row: nearest column
    await userEvent.keyboard('{ArrowDown}');
    expect(ticks[4]).toHaveFocus(); // last row: stays
    spies.forEach((s) => s.mockRestore());
  });

  it('opens the request in Logs on Enter', async () => {
    const h = renderDash(<TickStrip />, { logs: [log('abc 1', { received_at: at(1) })] });
    await strip();
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    expect(h.path()).toBe('/logs/abc%201');
  });

  it('shows the attempts of a failed request, in order, with their reasons', async () => {
    renderDash(<TickStrip />, {
      logs: [
        log('a', {
          status: 503,
          class: 'all_targets_failed',
          attempts: [
            { seq: 1, target: 'groq/a', key_name: 'k1', duration_ms: 30, class: 'rate_limited' },
            { seq: 2, target: 'gemini/b', key_name: 'k2', duration_ms: 40, class: 'upstream_5xx' },
          ],
        }),
      ],
    });
    await strip();
    const items = screen
      .getAllByRole('listitem')
      .filter((li) => li.closest('.dash-detail__attempts'));
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('groq/a');
    expect(items[0]).toHaveTextContent('rate_limited');
    expect(items[1]).toHaveTextContent('upstream_5xx');
  });

  it('announces only when the failed or fallback counts change, not per request', async () => {
    const h = renderDash(<TickStrip />, {
      logs: [log('a', { status: 500 }), log('b', { received_at: at(-5) })],
    });
    await strip();
    const live = currentAnnouncer().element!;
    expect(live).toHaveAttribute('aria-live', 'polite');
    // nothing is announced for what was already there on load
    expect(live).toHaveTextContent('');
    for (let i = 0; i < 4; i++) h.emit(completed(log(`ok${i}`, { received_at: at(20 + i) })));
    const list = await strip();
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(6));
    await new Promise((r) => setTimeout(r, 1200));
    expect(live).toHaveTextContent('');
    h.emit(completed(log('bad', { received_at: at(40), status: 502 })));
    await waitFor(() => expect(live).toHaveTextContent('2 failed, 0 needed a fallback'), {
      timeout: 3000,
    });
    expect(live.textContent).not.toMatch(/\b7\b/); // no running total
  });

  it('shows an error with a retry, never "No requests yet", when the logs cannot be read', async () => {
    const h = renderDash(<TickStrip />, { logs: [] });
    await screen.findByText('No requests yet');
    h.client.listLogs.mockRejectedValue(new Error('boom'));
    h.qc.clear();
    h.unmount();
    const h2 = renderDash(<TickStrip />, { logs: null });
    await screen.findByText("Relay's state could not be read");
    expect(screen.queryByText('No requests yet')).toBeNull();
    h2.client.listLogs.mockResolvedValue({ requests: [log('x')] });
    await userEvent.click(screen.getByRole('button', { name: 'Read the state again' }));
    await screen.findByRole('list', { name: 'Recent requests, oldest first' });
  });

  it('describes the pointer target only while the pointer is the last thing used', async () => {
    renderDash(<TickStrip />, {
      logs: [
        log('a', { received_at: at(3), route: 'third' }),
        log('b', { received_at: at(2), route: 'second' }),
      ],
    });
    const list = await strip();
    const ticks = within(list).getAllByRole('button');
    await userEvent.tab();
    await userEvent.keyboard('{ArrowLeft}');
    expect(ticks[0]).toHaveAttribute('data-current', 'true');
    await userEvent.hover(ticks[1] as HTMLElement);
    expect(ticks[1]).toHaveAttribute('data-current', 'true');
    await userEvent.keyboard('{ArrowRight}');
    expect(ticks[1]).toHaveAttribute('data-current', 'true');
    await userEvent.keyboard('{ArrowLeft}');
    expect(ticks[0]).toHaveAttribute('data-current', 'true'); // focus wins again after a key
    expect(ticks.filter((t) => t.hasAttribute('aria-describedby'))).toHaveLength(1);
  });

  it('invites a first test chat when there are no requests', async () => {
    const h = renderDash(<TickStrip />, { logs: [] });
    await screen.findByText('No requests yet');
    await userEvent.click(screen.getByRole('button', { name: 'Send a test chat' }));
    expect(h.path()).toBe('/test');
  });
});
