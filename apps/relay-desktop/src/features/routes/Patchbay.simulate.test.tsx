// SPDX-License-Identifier: Apache-2.0
import { NetworkError, Secret, type Schemas } from '@frapto/api-client';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import i18n from '../../i18n';
import { RoutesScreen } from './RoutesScreen';
import { ManualScheduler } from './simulate/scheduler.testkit';
import { apiError, mkRoute, renderRoutes, stubLayout, type RouteT } from './testkit';

type Attempt = Schemas['SimulateResponse']['attempts'][number];
const answer = (...attempts: Attempt[]): Schemas['SimulateResponse'] => ({
  route: 'main',
  attempts,
});
const at = (target: string, key_name = 'k', reason?: string): Attempt =>
  (reason === undefined ? { target, key_name } : { target, key_name, reason }) as Attempt;

let restore: () => void;
let sched: ManualScheduler;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
  sched = new ManualScheduler();
  __setAnnouncerForTest(createAnnouncer());
});
afterEach(() => {
  restore();
  vi.unstubAllGlobals();
});

const routes = (): RouteT[] => [mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['d/4'])];

async function open(o: Parameters<typeof renderRoutes>[1] = {}) {
  const h = renderRoutes(<RoutesScreen scheduler={sched} />, { routes: routes(), ...o });
  await screen.findByRole('listitem', { name: /a\/1/ });
  // the cords are drawn once the sockets are measured
  await waitFor(() =>
    expect(h.container.querySelectorAll('[data-route-cords="main"] [data-cord]')).toHaveLength(3),
  );
  return h;
}
const simButton = () => screen.getByRole('button', { name: 'Simulate' });
/** Click and let the relay's answer arrive (the replay then waits on the manual scheduler). */
async function simulate(user = userEvent.setup()) {
  await user.click(simButton());
  await waitFor(() => expect(sched.pending).toBeGreaterThan(0));
  return user;
}
const cord = (h: { container: HTMLElement }, id: string) =>
  h.container.querySelector<SVGGElement>(`[data-route-cords="main"] [data-cord="main#${id}"]`)!;
const tag = (h: { container: HTMLElement }, id: string) =>
  h.container.querySelector<SVGGElement>(`[data-route-cords="main"] [data-cord-tag="main#${id}"]`);
const states = (h: { container: HTMLElement }) =>
  [1, 2, 3].map((i) => cord(h, String(i)).getAttribute('data-sim'));
/** Lets the replay run to its end. */
const drain = () => {
  while (sched.pending > 0) tick();
};
const tick = () => {
  act(() => {
    sched.tick();
  });
};

describe('Simulate on the patchbay', () => {
  it('hides the button when there are no routes', async () => {
    renderRoutes(<RoutesScreen scheduler={sched} />, { routes: [] });
    await screen.findByText('No routes yet');
    expect(screen.queryByRole('button', { name: 'Simulate' })).toBeNull();
    expect(screen.queryByText(/Dry run/)).toBeNull();
  });

  it('always states that nothing is sent: idle, asking, playing, done and failed', async () => {
    const dry = 'Dry run: nothing is sent to any provider.';
    let release: (a: Schemas['SimulateResponse']) => void = () => undefined;
    const h = await open({
      simulate: () => new Promise((r) => (release = r)),
    });
    expect(screen.getByText(dry)).toBeVisible();
    const user = userEvent.setup();
    await user.click(simButton());
    expect(screen.getByText(dry)).toBeVisible(); // asking
    await act(async () => release(answer(at('a/1'), at('b/2'))));
    await waitFor(() => expect(sched.pending).toBe(1));
    expect(screen.getByText(dry)).toBeVisible(); // playing
    drain();
    expect(sched.pending).toBe(0);
    expect(screen.getByText(dry)).toBeVisible(); // done
    h.client.simulateRoute.mockRejectedValueOnce(new NetworkError('x'));
    await user.click(simButton());
    await screen.findByText(/No answer came back/);
    expect(screen.getByText(dry)).toBeVisible(); // failed
  });

  it('says what the dry run does not look at, in every state (review I3)', async () => {
    const scope =
      'It does not check capabilities (tools, images, length), budgets or which key a request rotates to.';
    await open({ simulate: () => answer(at('a/1'), at('b/2')) });
    expect(screen.getByText(scope)).toBeVisible();
    await simulate();
    expect(screen.getByText(scope)).toBeVisible();
    drain();
    expect(screen.getByText(scope)).toBeVisible();
  });

  it('never says "held back": a target the relay moved last is still tried, one with no key is not', async () => {
    const h = await open({
      simulate: () =>
        answer(at('a/1'), at('b/2', 'k', 'circuit_open'), {
          target: 'c/3',
          reason: 'all_keys_disabled',
        } as Attempt),
    });
    await simulate();
    drain();
    const rows = within(
      screen.getByRole('list', { name: 'Order a request would be tried in' }),
    ).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Tried first');
    expect(rows[1]).toHaveTextContent('Tried last');
    expect(rows[2]).toHaveTextContent('Not tried');
    expect(rows[2]).toHaveTextContent(
      'Every key for this provider is disabled, so it is not tried.',
    );
    const jack = (n: string) => screen.getByRole('listitem', { name: new RegExp(n) });
    expect(within(jack('b\\/2')).getByText('Tried last')).toBeInTheDocument();
    expect(within(jack('c\\/3')).getByText('Not tried')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/held back|would go to/i);
    expect(states(h)).toEqual(['try', 'skipped', 'skipped']);
  });

  it('never mentions money: a dry run has no price', async () => {
    await open({ simulate: () => answer(at('a/1')) });
    await simulate();
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/\$|cost|charge|spend|bill/i);
  });

  it('lights cords in attempt order and numbers them', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
    expect(states(h)).toEqual([null, null, null]); // nothing is lit before a run
    await simulate();
    expect(states(h)).toEqual(['try', 'off', 'off']);
    expect(tag(h, '2')).toBeNull(); // a cord not reached yet has no number
    tick();
    expect(states(h)).toEqual(['try', 'try', 'off']);
    expect(tag(h, '2')).not.toBeNull();
    tick();
    expect(states(h)).toEqual(['try', 'try', 'try']);
    expect(sched.pending).toBe(1);
    drain();
    expect(sched.pending).toBe(0);
    expect(states(h)).toEqual(['try', 'try', 'try']);
    const tagText = (i: string) => tag(h, i)?.querySelector('text')?.textContent;
    expect([1, 2, 3].map((i) => tagText(String(i)))).toEqual(['1', '2', '3']);
  });

  it('numbers by the order the relay would try, not the order in the config', async () => {
    const h = await open({ simulate: () => answer(at('c/3'), at('a/1'), at('b/2')) });
    await simulate();
    tick();
    tick();
    const tagText = (i: string) => tag(h, i)?.querySelector('text')?.textContent;
    // cord 1 of the config is a/1, which the relay tries second
    expect([1, 2, 3].map((i) => tagText(String(i)))).toEqual(['2', '3', '1']);
    expect(
      within(screen.getByRole('listitem', { name: /a\/1/ })).getByText('Attempt 2'),
    ).toBeInTheDocument();
  });

  it('lights one more step at each tick and lights a target with two keys in one go', async () => {
    const h = await open({
      simulate: () => answer(at('a/1', 'k1'), at('a/1', 'k2'), at('b/2', 'k3')),
    });
    await simulate();
    expect(states(h)).toEqual(['try', 'off', 'none']); // c/3 is not in the answer at all
    tick(); // second key of a/1: b/2 is still dark
    expect(states(h)).toEqual(['try', 'off', 'none']);
    tick();
    expect(states(h)).toEqual(['try', 'try', 'none']);
  });

  it('a target the relay leaves out of the plan is marked as not part of it', async () => {
    const h = await open({ simulate: () => answer(at('a/1')) });
    await simulate();
    drain();
    expect(states(h)).toEqual(['try', 'none', 'none']);
  });

  it('skipped targets are dim, labelled and have a shape, not colour only', async () => {
    const h = await open({
      simulate: () => answer(at('b/2'), at('c/3'), at('a/1', 'k', 'circuit_open')),
    });
    await simulate();
    drain();
    expect(sched.pending).toBe(0);
    const skipped = cord(h, '1');
    expect(skipped.getAttribute('data-sim')).toBe('skipped');
    // dashed cord in Cord blue (the resting form) and a slashed-circle shape in its tag
    expect(skipped.querySelector('.fr-cord[data-state="resting"]')).not.toBeNull();
    expect(tag(h, '1')?.querySelector('[data-shape="skipped"]')).not.toBeNull();
    expect(tag(h, '2')?.querySelector('[data-shape="skipped"]')).toBeNull();
    // the jack says it in words, with its own shape
    const jack = screen.getByRole('listitem', { name: /a\/1/ });
    expect(within(jack).getByText(/Tried last/)).toBeInTheDocument();
    expect(within(jack).getByText(/circuit open/)).toBeInTheDocument();
    expect(jack.querySelector('.pb-jack__sim [data-shape="skipped"]')).not.toBeNull();
    // and so does the list, with the whole sentence
    const list = screen.getByRole('list', { name: 'Order a request would be tried in' });
    const row = within(list).getAllByRole('listitem')[2]!;
    expect(row).toHaveTextContent('a/1');
    expect(row).toHaveTextContent('Tried last');
    expect(row).toHaveTextContent(
      'Its circuit is open after repeated failures, so it is tried last.',
    );
    expect(row).not.toHaveTextContent(/held back/i);
  });

  it('marks where a request would go first, not the first target of the config', async () => {
    const h = await open({
      simulate: () => answer(at('a/1', 'k', 'circuit_open'), at('b/2'), at('c/3')),
    });
    await simulate();
    drain();
    expect(sched.pending).toBe(0);
    expect(tag(h, '1')?.getAttribute('data-first')).toBeNull();
    expect(tag(h, '2')?.getAttribute('data-first')).toBe('true');
    expect(tag(h, '3')?.getAttribute('data-first')).toBeNull();
    expect(
      within(screen.getByRole('listitem', { name: /b\/2/ })).getByText('Tried first'),
    ).toBeInTheDocument();
    const rows = within(
      screen.getByRole('list', { name: 'Order a request would be tried in' }),
    ).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-first'))).toEqual([null, 'true', null]);
  });

  it('gives the whole order as text the moment the answer arrives (no motion needed)', async () => {
    await open({
      simulate: () => answer(at('a/1'), at('b/2', 'k', 'no_available_key'), at('c/3')),
    });
    await simulate();
    const list = screen.getByRole('list', { name: 'Order a request would be tried in' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3); // all there before the second tick
    expect(rows[0]).toHaveTextContent(/1.*a\/1.*Tried first/);
    expect(rows[1]).toHaveTextContent(/2.*b\/2.*Tried last.*no ready key/);
    expect(rows[2]).toHaveTextContent(/3.*c\/3.*Next, if the one before fails/);
  });

  it('announces one sentence, not each step', async () => {
    await open({
      simulate: () => answer(at('a/1', 'k', 'circuit_open'), at('b/2'), at('c/3')),
    });
    const live = () => screen.getByTestId('sim-live');
    expect(live()).toHaveTextContent('');
    await simulate();
    const said = live().textContent;
    expect(said).toBe(
      'By the saved order and health, b/2 is tried first. 1 target was moved back: a/1.',
    );
    tick();
    expect(live().textContent).toBe(said);
    tick();
    expect(live().textContent).toBe(said);
    tick();
    expect(live().textContent).toBe(said);
    expect(live()).toHaveAttribute('role', 'status');
    expect(within(live()).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('says so when no target is ready to take the request first', async () => {
    const h = await open({
      simulate: () =>
        answer(
          at('a/1', 'k', 'all_keys_disabled'),
          at('b/2', 'k', 'circuit_open'),
          at('c/3', 'k', 'circuit_open'),
        ),
    });
    await simulate();
    drain();
    expect(sched.pending).toBe(0);
    expect(screen.getByTestId('sim-live').textContent).toBe(
      'No target is in good shape: each is tried last or not at all.',
    );
    expect(states(h)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(h.container.querySelector('[data-first="true"]')).toBeNull();
  });

  it('a route with no attempts says there is nothing to order', async () => {
    await open({ simulate: () => answer() });
    await userEvent.setup().click(simButton());
    expect(
      await screen.findByText(
        'The relay has no target to send this route to, so there is no order to show.',
        {
          selector: '[data-testid="sim-live"]',
        },
      ),
    ).toBeInTheDocument();
    expect(sched.pending).toBe(0);
  });

  it('shows the unsaved notice when the order is dirty, and does not light the board', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
    const user = userEvent.setup();
    expect(screen.queryByText(/This route has unsaved changes/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    expect(
      screen.getByText(
        /This route has unsaved changes\. The simulation follows the order saved in Relay/,
      ),
    ).toBeVisible();
    await user.click(simButton());
    await waitFor(() =>
      expect(h.client.simulateRoute).toHaveBeenCalledWith('main', expect.anything()),
    );
    const list = await screen.findByRole('list', {
      name: 'Order saved in Relay, as the simulation saw it',
    });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(h.container.querySelectorAll('[data-route-cords="main"] [data-sim]')).toHaveLength(0);
    expect(h.container.querySelector('.pb-jack__sim')).toBeNull();
    expect(sched.pending).toBe(0);
    expect(screen.getByTestId('sim-live').textContent).toContain('unsaved');
    // saving or discarding the edits takes the notice away
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByText(/This route has unsaved changes/)).toBeNull());
    expect(screen.queryByRole('list', { name: /Order saved in Relay/ })).toBeNull();
  });

  it.each([
    ['unreachable', () => new NetworkError('boom'), /No answer came back/],
    ['504', () => apiError(504, 'upstream_timeout'), /No answer came back/],
    ['unknown', () => apiError(500, 'weird_type'), /Something unexpected happened/],
    ['unauthorized', () => apiError(401, 'unauthorized'), /did not accept the token/],
  ])("%s: a fixed sentence, none of the relay's words", async (_n, make, text) => {
    const secret = 'sk-SECRET-relay-words-0123456789';
    const err = make();
    err.message = `${secret} ${err.message}`;
    await open({ simulate: () => Promise.reject(err) });
    await userEvent.setup().click(simButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveTextContent('The simulation did not finish');
    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.textContent).not.toContain('weird_type');
  });

  it('a reason text the app does not know is not shown', async () => {
    await open({
      simulate: () => answer(at('a/1', 'k', '<img src=x onerror=alert(1)> db password'), at('b/2')),
    });
    await simulate();
    drain();
    expect(sched.pending).toBe(0);
    expect(document.body.textContent).not.toContain('db password');
    expect(document.querySelector('img')).toBeNull();
    const row = within(
      screen.getByRole('list', { name: 'Order a request would be tried in' }),
    ).getAllByRole('listitem')[0]!;
    expect(row).toHaveTextContent('reason unknown');
  });

  it('reduced motion: the final state at once, nothing left to play', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('reduce'),
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    }));
    const h = await open({
      simulate: () => answer(at('b/2'), at('c/3'), at('a/1', 'k', 'circuit_open')),
    });
    await userEvent.setup().click(simButton());
    await waitFor(() => expect(states(h)).toEqual(['skipped', 'try', 'try']));
    expect(sched.pending).toBe(0);
    expect(h.container.querySelector('[data-fresh="true"]')).toBeNull();
    expect(screen.getByTestId('sim-live').textContent).toContain(
      'By the saved order and health, b/2 is tried first.',
    );
  });

  it('the button is operable by keyboard alone', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2')) });
    const user = userEvent.setup();
    simButton().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(h.client.simulateRoute).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sched.pending).toBe(1));
    expect(simButton()).toHaveFocus(); // focus is not taken away by the run
    await user.keyboard(' ');
    await waitFor(() => expect(h.client.simulateRoute).toHaveBeenCalledTimes(2));
  });

  it('a held Enter asks once: key repeat is not another click (review M1)', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2')) });
    const user = userEvent.setup();
    simButton().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(h.client.simulateRoute).toHaveBeenCalledTimes(1));
    // the browser sends keydown again and again while the key is held; each would click
    const passed = fireEvent.keyDown(simButton(), { key: 'Enter', repeat: true });
    expect(passed).toBe(false); // default prevented: no click follows
    // a first press is left alone
    expect(fireEvent.keyDown(simButton(), { key: 'Enter', repeat: false })).toBe(true);
    expect(fireEvent.keyDown(simButton(), { key: ' ', repeat: true })).toBe(false);
    expect(h.client.simulateRoute).toHaveBeenCalledTimes(1);
  });

  it('asks about the route shown by default, and a typed model goes to the relay as typed', async () => {
    const h = await open({ simulate: () => answer(at('a/1')) });
    const user = userEvent.setup();
    const field = screen.getByLabelText('Model to simulate');
    expect(field).toHaveValue('main');
    await user.click(simButton());
    await waitFor(() =>
      expect(h.client.simulateRoute).toHaveBeenLastCalledWith('main', expect.anything()),
    );
    await user.clear(field);
    await user.type(field, 'fast');
    await user.click(simButton());
    await waitFor(() =>
      expect(h.client.simulateRoute).toHaveBeenLastCalledWith('fast', expect.anything()),
    );
  });

  it('offers the route names and the models of the routes as suggestions', async () => {
    await open({ simulate: () => answer(at('a/1')) });
    const field = screen.getByLabelText('Model to simulate');
    const list = document.getElementById(field.getAttribute('list') ?? '') as HTMLDataListElement;
    expect([...list.options].map((o) => o.value)).toEqual([
      'main',
      'fast',
      'a/1',
      'b/2',
      'c/3',
      'd/4',
    ]);
  });

  it('an answer about another route lists its order and leaves this board alone', async () => {
    const h = await open({ simulate: (m) => ({ route: m, attempts: [at('d/4')] }) });
    const user = userEvent.setup();
    const field = screen.getByLabelText('Model to simulate');
    await user.clear(field);
    await user.type(field, 'fast');
    await user.click(simButton());
    await screen.findByRole('list', { name: 'Order a request would be tried in' });
    expect(screen.getByText(/This answer is for fast\. The board shows main/)).toBeVisible();
    expect(h.container.querySelectorAll('[data-route-cords="main"] [data-sim]')).toHaveLength(0);
  });

  it('a blank model is refused with a fixed sentence and nothing is asked', async () => {
    const h = await open({ simulate: () => answer(at('a/1')) });
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText('Model to simulate'));
    await user.click(simButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That route or model name cannot be simulated.',
    );
    expect(h.client.simulateRoute).not.toHaveBeenCalled();
  });

  it('switching to another route drops the old result and puts that route in the box', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2')) });
    const user = userEvent.setup();
    await simulate(user);
    await user.click(screen.getByRole('button', { name: /fast/ }));
    await waitFor(() => expect(h.path()).toBe('/routes/fast'));
    expect(screen.queryByRole('list', { name: 'Order a request would be tried in' })).toBeNull();
    expect(screen.getByLabelText('Model to simulate')).toHaveValue('fast');
    expect(screen.getByTestId('sim-live')).toHaveTextContent('');
  });

  it('asking again starts over from the first cord', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
    const user = await simulate();
    tick();
    expect(states(h)).toEqual(['try', 'try', 'off']);
    await user.click(simButton());
    await waitFor(() => expect(states(h)).toEqual(['try', 'off', 'off']));
  });

  it('a truncated answer says how many steps are shown', async () => {
    await open({
      simulate: () => answer(...Array.from({ length: 101 }, (_v, i) => at(`p${i}/m`))),
    });
    await userEvent.setup().click(simButton());
    expect(await screen.findByText('Only the first 100 steps are shown.')).toBeVisible();
  });

  it('is off while the relay cannot be reached', async () => {
    const h = await open({ simulate: () => answer(at('a/1')) });
    h.rerenderState({
      kind: 'lost',
      since: 0,
      lastGood: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
    });
    await waitFor(() => expect(simButton()).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.setup().click(simButton());
    expect(h.client.simulateRoute).not.toHaveBeenCalled();
  });

  describe('what the screen shows at each step, and what it keeps quiet', () => {
    it('keeps the room for a jack and says nothing about it until its cord is lit', async () => {
      const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
      await simulate();
      const jackB = screen.getByRole('listitem', { name: /b\/2/ });
      const place = () => jackB.querySelector<HTMLElement>('.pb-jack__sim');
      expect(place()).not.toBeNull(); // the room is kept, so the board does not shift at each step
      expect(place()).toHaveAttribute('data-lit', 'false');
      expect(within(jackB).queryByText('Attempt 2')).toBeNull();
      expect(jackB).not.toHaveAttribute('data-sim');
      tick();
      expect(place()).not.toHaveAttribute('data-lit');
      expect(within(jackB).getByText('Attempt 2')).toBeInTheDocument();
      expect(jackB).toHaveAttribute('data-sim', 'try');
      expect(jackB).toHaveAttribute('data-sim-fresh', 'true');
      expect(screen.getByRole('listitem', { name: /a\/1/ })).not.toHaveAttribute('data-sim-fresh');
      expect(cord(h, '2')).toHaveAttribute('data-fresh', 'true');
      expect(cord(h, '1')).not.toHaveAttribute('data-fresh');
      drain();
      expect(h.container.querySelector('[data-fresh]')).toBeNull();
    });

    it('rows of the list are unlit until the replay reaches them, and all lit at the end', async () => {
      const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
      await simulate();
      const lit = () =>
        [...h.container.querySelectorAll('.sim__row')].map((r) => r.getAttribute('data-lit'));
      expect(lit()).toEqual(['true', 'false', 'false']);
      tick();
      expect(lit()).toEqual(['true', 'true', 'false']);
      drain();
      expect(lit()).toEqual(['true', 'true', 'true']);
    });

    it('draws nothing on the cords of the other routes', async () => {
      const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
      await simulate();
      expect(h.container.querySelectorAll('[data-route-cords="fast"] [data-sim]')).toHaveLength(0);
      expect(h.container.querySelector('[data-route-cords="fast"]')).not.toHaveAttribute(
        'data-replay',
      );
      expect(h.container.querySelector('[data-route-cords="main"]')).toHaveAttribute(
        'data-replay',
        'true',
      );
    });

    it('a target another route shares is lit on the asked route only (review S5)', async () => {
      const h = await open({
        routes: [mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['a/1', 'b/2'])],
        simulate: () => answer(at('a/1'), at('b/2'), at('c/3')),
      });
      await simulate();
      drain();
      expect(states(h)).toEqual(['try', 'try', 'try']);
      const other = h.container.querySelectorAll('[data-route-cords="fast"] [data-cord]');
      expect(other.length).toBeGreaterThan(0);
      for (const c of other) expect(c.getAttribute('data-sim')).toBeNull();
      expect(
        h.container.querySelectorAll('[data-route-cords="fast"] [data-cord-tag]'),
      ).toHaveLength(0);
    });

    it('the visible outcome line is hidden from a screen reader, which hears the live sentence', async () => {
      const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
      await simulate();
      const line = h.container.querySelector('.sim__result');
      expect(line).toHaveAttribute('aria-hidden', 'true');
      expect(line).toHaveTextContent('By the saved order and health, a/1 is tried first.');
    });

    it('gives the first target its own shape and the rest theirs', async () => {
      const h = await open({
        simulate: () => answer(at('a/1'), at('b/2'), at('c/3', 'k', 'circuit_open')),
      });
      await simulate();
      const shape = (i: number) =>
        h.container
          .querySelectorAll('.sim__row')
          [i]?.querySelector('.sim-mark')
          ?.getAttribute('data-shape');
      expect([0, 1, 2].map(shape)).toEqual(['first', 'try', 'skipped']);
    });

    it('makes the tag of a held back target wider, for its slashed circle', async () => {
      const h = await open({
        simulate: () => answer(at('a/1'), at('b/2', 'k', 'circuit_open'), at('c/3')),
      });
      await simulate();
      drain();
      const width = (id: string) => tag(h, id)?.querySelector('rect')?.getAttribute('width');
      expect(width('1')).toBe('26');
      expect(width('2')).toBe('42');
    });

    it('lists at most four key names of a target, then an ellipsis', async () => {
      const h = await open({
        simulate: () =>
          answer(
            at('a/1', 'k1'),
            at('a/1', 'k2'),
            at('a/1', 'k3'),
            at('a/1', 'k4'),
            at('a/1', 'k5'),
          ),
      });
      await simulate();
      drain();
      const keys = h.container.querySelector('.sim__keys');
      expect(keys).toHaveTextContent('Keys: k1, k2, k3, k4…');
      expect(h.container.querySelectorAll('.sim__row')).toHaveLength(1);
    });

    it('a step without a key name adds no key to the line', async () => {
      const h = await open({
        simulate: () =>
          answer({ target: 'a/1' } as Attempt, { target: 'a/1', key_name: 'k2' } as Attempt),
      });
      await simulate();
      drain();
      expect(h.container.querySelector('.sim__keys')).toHaveTextContent(/^Keys: k2$/);
    });

    it('trims the model before asking, and the button is busy while the relay answers', async () => {
      let release: (r: Schemas['SimulateResponse']) => void = () => undefined;
      const h = await open({
        simulate: () => new Promise<Schemas['SimulateResponse']>((res) => (release = res)),
      });
      const user = userEvent.setup();
      const field = screen.getByLabelText('Model to simulate');
      await user.clear(field);
      await user.type(field, '  fast  ');
      await user.click(simButton());
      await waitFor(() =>
        expect(h.client.simulateRoute).toHaveBeenLastCalledWith('fast', expect.anything()),
      );
      const busy = screen.getByRole('button', { name: 'Asking Relay' });
      expect(busy).toHaveAttribute('aria-disabled', 'true');
      await act(async () => release(answer()));
      expect(screen.getByRole('button', { name: 'Simulate' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
    });

    it('stays silent when another live region has just said the same sentence', async () => {
      const shared = createAnnouncer();
      __setAnnouncerForTest(shared);
      await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
      expect(
        shared.claim('By the saved order and health, a/1 is tried first.', 'somewhere-else'),
      ).toBe(true);
      await simulate();
      expect(screen.getByTestId('sim-live').textContent).toBe('');
    });
  });
});

describe('a finished answer when the config changes underneath it (review I1)', () => {
  it('is taken off the board, the list, the sentence and the live region together', async () => {
    const h = await open({ simulate: () => answer(at('a/1'), at('b/2'), at('c/3')) });
    await simulate();
    drain();
    expect(document.querySelector('.sim__list')).not.toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('sim-live').textContent).toBe(
        'By the saved order and health, a/1 is tried first.',
      ),
    );
    // another window reorders the same route: the relay's config has a new version
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(states(h)).toEqual([null, null, null]));
    expect(document.querySelector('.sim__list')).toBeNull();
    expect(document.querySelector('.sim__result')).toBeNull();
    expect(screen.getByTestId('sim-live').textContent).toBe('');
    expect(screen.getByRole('button', { name: 'Simulate' })).toBeEnabled(); // ready to ask again
    // asking again gives the new order
    h.client.simulateRoute.mockImplementation(async () => answer(at('c/3'), at('b/2'), at('a/1')));
    await simulate();
    await waitFor(() =>
      expect(screen.getByTestId('sim-live').textContent).toBe(
        'By the saved order and health, c/3 is tried first.',
      ),
    );
  });

  it('an answer still on its way is ignored when the config changes', async () => {
    let release: (a: Schemas['SimulateResponse']) => void = () => undefined;
    const h = await open({ simulate: () => new Promise((r) => (release = r)) });
    await userEvent.setup().click(simButton());
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await act(async () => release(answer(at('a/1'), at('b/2'), at('c/3'))));
    expect(document.querySelector('.sim__list')).toBeNull();
    expect(states(h)).toEqual([null, null, null]);
  });
});
