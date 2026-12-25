// SPDX-License-Identifier: Apache-2.0
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { RoutesScreen } from './RoutesScreen';
import { mkRoute, renderRoutes, stubLayout } from './testkit';

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => restore());

const routes = () => [mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['d/4'])];
const order = () =>
  within(screen.getByRole('list', { name: /Tried in this order/ }))
    .getAllByRole('listitem')
    .map((li) => li.getAttribute('data-sid'));
const grip = (id: string) => screen.getByRole('button', { name: new RegExp(`^Move ${id},`) });
/** dnd-kit speaks through its own live region, outside the app root. */
const spoken = () => document.querySelector('[role="status"][id^="DndLiveRegion"]')?.textContent;

describe('Patchbay editing', () => {
  it('keyboard: Space, ArrowDown, Space reorders and announces the move', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    grip('a/1').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(spoken()).toMatch(/Picked up a\/1 from position 1 of 3/));
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(spoken()).toMatch(/a\/1 is over position 2 of 3/));
    await user.keyboard(' ');
    await waitFor(() => expect(order()).toEqual(['b/2', 'a/1', 'c/3']));
    expect(spoken()).toMatch(/Moved a\/1 from position 1 to position 2/);
    // The numbers followed the targets.
    expect(screen.getByRole('listitem', { name: /^1\. b\/2/ })).toBeInTheDocument();
    expect(screen.getByRole('listitem', { name: /^2\. a\/1/ })).toBeInTheDocument();
    // Nothing was sent: the order is a draft until it is saved.
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
  });

  it('keyboard: Escape cancels the move', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    grip('a/1').focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(spoken()).toMatch(/Move cancelled. a\/1 is back at position 1/));
    expect(order()).toEqual(['a/1', 'b/2', 'c/3']);
    expect(screen.getByText('No unsaved changes')).toBeInTheDocument();
  });

  it('keyboard: the handle gets its focus back after the drop', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    grip('a/1').focus();
    await user.keyboard(' {ArrowDown} ');
    await waitFor(() => expect(order()).toEqual(['b/2', 'a/1', 'c/3']));
    await waitFor(() => expect(document.activeElement).toBe(grip('a/1')));
  });

  it('pointer drag reorders and renumbers cords', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const handle = grip('c/3');
    const user = userEvent.setup();
    // Rows sit 60px apart in the test layout; c/3 is third (y = 140..188), drop it on the first.
    await user.pointer([
      { keys: '[MouseLeft>]', target: handle, coords: { x: 540, y: 164 } },
      { coords: { x: 540, y: 150 } },
      { coords: { x: 540, y: 100 } },
      { coords: { x: 540, y: 44 } },
      { keys: '[/MouseLeft]' },
    ]);
    await waitFor(() => expect(order()).toEqual(['c/3', 'a/1', 'b/2']));
    await waitFor(() => {
      const tags = [...h.container.querySelectorAll('[data-route-cords="main"] .pb-tag text')];
      expect(tags.map((n) => n.textContent)).toEqual(['1', '2', '3']);
    });
  });

  it('move-up/move-down buttons reorder and keep focus on the moved target', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    expect(order()).toEqual(['b/2', 'a/1', 'c/3']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move a/1 one down' }));
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    // At the bottom: the button stays where focus is, and says it cannot go further.
    expect(order()).toEqual(['b/2', 'c/3', 'a/1']);
    const down = screen.getByRole('button', { name: 'Move a/1 one down' });
    expect(down).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(down);
    await user.click(down);
    expect(order()).toEqual(['b/2', 'c/3', 'a/1']);
    // A polite note says what happened.
    expect(
      screen
        .getAllByRole('status')
        .some((n) => /Moved a\/1 from position 2 to position 3/.test(n.textContent ?? '')),
    ).toBe(true);
  });

  it('the first target cannot go up, the last cannot go down', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    expect(screen.getByRole('button', { name: 'Move a/1 one up' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Move c/3 one down' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('announcements are localized (ja/en)', async () => {
    await i18n.changeLanguage('ja');
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /が試す順/ });
    const user = userEvent.setup();
    const g = screen.getByRole('button', { name: /^a\/1 を移動/ });
    g.focus();
    await user.keyboard(' ');
    await waitFor(() => expect(spoken()).toMatch(/a\/1 を持ち上げました \(1 \/ 3 番目\)/));
    await user.keyboard('{ArrowDown} ');
    await waitFor(() => expect(spoken()).toMatch(/a\/1 を 1 番目から 2 番目へ移動しました/));
  });

  it('removing a target drops it from the draft and moves focus to the next one', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove b/2 from this route' }));
    expect(order()).toEqual(['a/1', 'c/3']);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Remove c/3 from this route' }),
    );
  });

  it('does nothing while the screen shows stale data', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    await act(async () => {
      h.rerenderState({
        kind: 'lost',
        info: { baseUrl: 'http://127.0.0.1:4141', token: undefined as never },
        stream: { state: 'closed' },
      } as never);
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    expect(order()).toEqual(['a/1', 'b/2', 'c/3']);
  });
});

describe('Patchbay editing: announcements and scale', () => {
  it('the handle is described in the UI language, not as "sortable"', async () => {
    renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    expect(grip('a/1')).toHaveAttribute('aria-roledescription', 'reorderable target');
    await act(() => i18n.changeLanguage('ja'));
    expect(
      document
        .querySelector('[data-sid="a/1"] [aria-roledescription]')
        ?.getAttribute('aria-roledescription'),
    ).toBe('並べ替えできるターゲット');
  });

  it('30 targets: a keyboard drag moves one target three places', async () => {
    const names = Array.from({ length: 30 }, (_v, i) => `p${i}/m${i}`);
    renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', names)] });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    grip('p0/m0').focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    await user.keyboard(' ');
    await waitFor(() =>
      expect(order().slice(0, 5)).toEqual(['p1/m1', 'p2/m2', 'p3/m3', 'p0/m0', 'p4/m4']),
    );
    expect(order()).toHaveLength(30);
  });

  it('stops following the cords when the screen goes away mid-glide', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    grip('a/1').focus();
    await user.keyboard(' ');
    await user.keyboard('{ArrowDown}');
    await user.keyboard(' ');
    await waitFor(() => expect(order()).toEqual(['b/2', 'a/1', 'c/3']));
    const raf = vi.spyOn(window, 'requestAnimationFrame');
    h.unmount();
    raf.mockClear();
    await new Promise((r) => setTimeout(r, 450));
    expect(raf).not.toHaveBeenCalled();
    raf.mockRestore();
  });
});
