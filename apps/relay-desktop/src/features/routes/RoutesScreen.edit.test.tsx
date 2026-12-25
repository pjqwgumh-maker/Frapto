// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '@testing-library/react';
import i18n from '../../i18n';
import { RoutesScreen } from './RoutesScreen';
import { apiError, mkRoute, renderRoutes, stubLayout } from './testkit';

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => restore());

const routes = () => [mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['d/4'])];
const providers = [
  {
    id: 'groq',
    type: 'openai-compat',
    category: 'chat' as const,
    keys: [],
    effective: { category: 'chat' },
  },
  {
    id: 'tavily',
    type: 'tavily',
    category: 'search' as const,
    keys: [],
    effective: { category: 'search' },
  },
];
const order = () =>
  within(screen.getByRole('list', { name: /Tried in this order/ }))
    .getAllByRole('listitem')
    .map((li) => li.getAttribute('data-sid'));
const ready = () => screen.findByRole('list', { name: /Tried in this order/ });

describe('RoutesScreen editing', () => {
  it('saves a new order with the ETag it read and shows it as saved', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    const save = screen.getByRole('button', { name: 'Save route order' });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    await waitFor(() =>
      expect(screen.getByText(/Saved\. Relay uses this order/)).toBeInTheDocument(),
    );
    expect(h.client.putRoute.mock.calls[0]![2]).toBe('"c1"');
    expect(order()).toEqual(['b/2', 'a/1', 'c/3']);
  });

  it('412 opens the comparison; Keep mine saves over the newest version', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', {
      name: 'The config changed while you were editing',
    });
    expect(h.server.writes).toHaveLength(0);
    const theirs = within(dlg).getByRole('region', { name: 'On the server now' });
    const mine = within(dlg).getByRole('region', { name: 'Your change' });
    expect(
      within(theirs)
        .getAllByRole('listitem')
        .map((l) => l.textContent),
    ).toEqual(['1.c/3\u2195 Moved', '2.b/2\u2195 Moved', '3.a/1\u2195 Moved']);
    expect(within(mine).getAllByRole('listitem')).toHaveLength(3);
    await user.click(
      within(dlg).getByRole('button', { name: /^Save my changes on the server version/ }),
    );
    await waitFor(() => expect(h.server.writes).toHaveLength(1));
    expect(h.server.writes[0]!.route.targets.map((t) => t.model)).toEqual(['b/2', 'a/1', 'c/3']);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // as after a plain save, the screen says so (found against the real relay, Task 15)
    expect(await screen.findByText(/Saved\. Relay uses this order/)).toBeInTheDocument();
  });

  it('412 then Use the server version drops the draft', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    await user.click(within(dlg).getByRole('button', { name: 'Use the server version' }));
    await waitFor(() => expect(order()).toEqual(['c/3', 'b/2', 'a/1']));
    expect(h.server.writes).toHaveLength(0);
  });

  it('closing the comparison decides nothing and offers it again', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    await user.click(within(dlg).getByRole('button', { name: 'Decide later' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(order()).toEqual(['b/2', 'a/1', 'c/3']);
    await user.click(screen.getByRole('button', { name: 'Compare the versions' }));
    expect(await screen.findByRole('dialog', { name: /config changed/ })).toBeInTheDocument();
    expect(h.server.writes).toHaveLength(0);
  });

  it('says so when only something else in the config changed', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['a/1', 'b/2', 'c/3']), mkRoute('fast', ['d/4', 'e/5'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    expect(within(dlg).getByText(/Something else in the config changed/)).toBeInTheDocument();
  });

  it('a deleted route leaves only Use the server version', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    expect(
      within(dlg).getByRole('button', { name: /^Save my changes on the server version/ }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(within(dlg).getByText(/no longer exists on the server/)).toBeInTheDocument();
  });

  it('422 problems appear on the target row and the route is not claimed saved', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.client.putRoute.mockRejectedValueOnce(
      apiError(422, 'invalid_config', {
        problems: [{ path: 'routes[0].targets[1]', message: 'unknown provider "a"' }],
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const row = await screen.findByRole('listitem', { name: /^2\. a\/1/ });
    expect(within(row).getByText(/unknown provider "a"/)).toBeInTheDocument();
    expect(within(row).getByText('Relay refused this target:')).toBeInTheDocument();
    expect(screen.getByText('The order was not saved')).toBeInTheDocument();
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
  });

  it('leaving with unsaved changes asks for confirmation', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    await user.click(screen.getByRole('button', { name: /fast/ }));
    const dlg = await screen.findByRole('dialog', { name: 'Leave without saving?' });
    expect(h.path()).toBe('/routes');
    await user.click(within(dlg).getByRole('button', { name: 'Keep editing' }));
    expect(h.path()).toBe('/routes');
    expect(order()).toEqual(['b/2', 'a/1', 'c/3']);
    await user.click(screen.getByRole('button', { name: /fast/ }));
    await user.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    await waitFor(() => expect(h.path()).toBe('/routes/fast'));
  });

  it('leaving a clean route asks nothing', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    await userEvent.setup().click(screen.getByRole('button', { name: /fast/ }));
    await waitFor(() => expect(h.path()).toBe('/routes/fast'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('delete in_use shows defaults and aliases', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    h.client.deleteRoute.mockRejectedValueOnce(
      apiError(409, 'in_use', { references: { defaults: ['chat'], aliases: ['gpt-4o'] } }),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete route' }));
    const dlg = await screen.findByRole('dialog', { name: 'Delete main?' });
    await user.click(within(dlg).getByRole('button', { name: 'Delete route' }));
    expect(await within(dlg).findByText('Default for: chat')).toBeInTheDocument();
    expect(within(dlg).getByText('Aliases: gpt-4o')).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: 'Delete route' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(h.server.routes).toHaveLength(2);
  });

  it('delete removes the route and shows the next one', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete route' }));
    const dlg = await screen.findByRole('dialog', { name: 'Delete main?' });
    await user.click(within(dlg).getByRole('button', { name: 'Delete route' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.client.deleteRoute).toHaveBeenCalledWith('main', '"c1"');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /fast/ })).toHaveAttribute('aria-current', 'true'),
    );
  });

  it('delete after the config moved asks again instead of deleting by surprise', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete route' }));
    const dlg = await screen.findByRole('dialog', { name: 'Delete main?' });
    h.server.change([mkRoute('main', ['z/9']), mkRoute('fast', ['d/4'])]);
    await user.click(within(dlg).getByRole('button', { name: 'Delete route' }));
    const c = await screen.findByRole('dialog', { name: /config changed/ });
    expect(h.server.routes).toHaveLength(2);
    expect(within(c).getByText('z/9')).toBeInTheDocument();
    await user.click(within(c).getByRole('button', { name: 'Delete anyway' }));
    await waitFor(() => expect(h.server.routes.map((r) => r.name)).toEqual(['fast']));
  });

  it('create route validates the name pattern before sending', async () => {
    const h = renderRoutes(<RoutesScreen />, {
      routes: routes(),
      providers: providers as never,
      models: [{ provider: 'groq', model: 'llama-3.3-70b' }],
    });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Create route' }));
    const dlg = await screen.findByRole('dialog', { name: 'Create a route' });
    await within(dlg).findByRole('option', { name: /groq/ });
    await user.type(within(dlg).getByLabelText('Route name'), '-bad name');
    await user.selectOptions(within(dlg).getByLabelText('Provider'), 'groq');
    await user.type(within(dlg).getByLabelText('Model'), 'llama-3.3-70b');
    await user.click(within(dlg).getByRole('button', { name: 'Create route' }));
    expect(within(dlg).getByText(/starting with a letter or digit/)).toBeInTheDocument();
    expect(h.client.createRoute).not.toHaveBeenCalled();
    // An existing name is refused before sending, too.
    await user.clear(within(dlg).getByLabelText('Route name'));
    await user.type(within(dlg).getByLabelText('Route name'), 'fast');
    await user.click(within(dlg).getByRole('button', { name: 'Create route' }));
    expect(within(dlg).getByText('A route named fast already exists.')).toBeInTheDocument();
    expect(h.client.createRoute).not.toHaveBeenCalled();
    await user.clear(within(dlg).getByLabelText('Route name'));
    await user.type(within(dlg).getByLabelText('Route name'), 'smart.v2');
    await user.click(within(dlg).getByRole('button', { name: 'Create route' }));
    await waitFor(() => expect(h.client.createRoute).toHaveBeenCalledTimes(1));
    expect(h.client.createRoute.mock.calls[0]![0]).toEqual({
      name: 'smart.v2',
      category: 'chat',
      strategy: 'priority',
      targets: [{ model: 'groq/llama-3.3-70b' }],
    });
    await waitFor(() => expect(h.path()).toBe('/routes/smart.v2'));
  });

  it('add target puts the new target last in the draft, nothing sent', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes(), providers: providers as never });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add target' }));
    const dlg = await screen.findByRole('dialog', { name: 'Add a target to main' });
    await within(dlg).findByRole('option', { name: /groq/ });
    // Only providers of the route's own category are offered.
    expect(within(dlg).queryByRole('option', { name: /tavily/ })).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Add as last target' }));
    expect(within(dlg).getByText('Choose a provider.')).toBeInTheDocument();
    await user.selectOptions(within(dlg).getByLabelText('Provider'), 'groq');
    await user.type(within(dlg).getByLabelText('Model'), 'llama');
    await user.click(within(dlg).getByRole('button', { name: 'Add as last target' }));
    await waitFor(() => expect(order()).toEqual(['a/1', 'b/2', 'c/3', 'groq/llama']));
    expect(h.client.putRoute).not.toHaveBeenCalled();
  });

  it('add target refuses a target the route already has', async () => {
    renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['groq/llama'])],
      providers: providers as never,
    });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add target' }));
    const dlg = await screen.findByRole('dialog', { name: /Add a target/ });
    await within(dlg).findByRole('option', { name: /groq/ });
    await user.selectOptions(within(dlg).getByLabelText('Provider'), 'groq');
    await user.type(within(dlg).getByLabelText('Model'), 'llama');
    await user.click(within(dlg).getByRole('button', { name: 'Add as last target' }));
    expect(within(dlg).getByText('groq/llama is already in this route.')).toBeInTheDocument();
  });

  /** Hold the next PUT until `release()`, then let the fake relay answer it. */
  function holdNextPut(h: ReturnType<typeof renderRoutes>) {
    const real = h.client.putRoute.getMockImplementation() as (...a: unknown[]) => Promise<unknown>;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.client.putRoute.mockImplementationOnce(async (...a: unknown[]) => {
      await gate;
      return real(...a);
    });
    return release;
  }

  it('keep mine: the dialog stays open and busy while the PUT is in flight', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['a/1', 'b/2', 'c/3', 'e/5']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    const release = holdNextPut(h);
    await user.click(within(dlg).getByRole('button', { name: /^Save my changes on the server/ }));
    await waitFor(() => expect(h.client.putRoute).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('dialog', { name: /config changed/ })).toBeInTheDocument();
    expect(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: /^Save my changes on the server/,
      }),
    ).toHaveAttribute('aria-busy', 'true');
    expect(h.server.writes).toHaveLength(0);
    await act(async () => release());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The target the other side added survived the merge.
    expect(h.server.writes[0]!.route.targets.map((t) => t.model)).toEqual([
      'b/2',
      'a/1',
      'c/3',
      'e/5',
    ]);
  });

  it('keep mine: a second 412 reopens the comparison with the newest version', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    // Someone writes again between the refetch and the PUT.
    const realGet = h.client.getRoute.getMockImplementation() as (
      n: string,
    ) => Promise<{ route: unknown }>;
    h.client.getRoute.mockImplementationOnce(async (name: string) => {
      const r = await realGet(name);
      h.server.change([mkRoute('main', ['b/2', 'a/1', 'c/3', 'z/9']), mkRoute('fast', ['d/4'])]);
      return r;
    });
    await user.click(within(dlg).getByRole('button', { name: /^Save my changes on the server/ }));
    await waitFor(() => expect(h.client.putRoute).toHaveBeenCalledTimes(2));
    const again = await screen.findByRole('dialog', { name: /config changed/ });
    await waitFor(() =>
      expect(
        within(within(again).getByRole('region', { name: 'On the server now' })).getAllByRole(
          'listitem',
        )[3]?.textContent,
      ).toContain('z/9'),
    );
    expect(h.server.writes).toHaveLength(0);
    expect(
      within(again).getByRole('button', { name: /^Save my changes on the server/ }),
    ).not.toHaveAttribute('aria-busy', 'true');
  });

  it('keep mine says what it will do, and says so when the merge is a judgement call', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['a/1', 'b/2', 'c/3', 'e/5']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    expect(within(dlg).getByText(/Both sides changed this route/)).toBeInTheDocument();
    expect(within(dlg).getByText(/laid over the server order/)).toBeInTheDocument();
  });

  it('keep mine: when only the other side added a target and the user did not reorder, no judgement call is claimed', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove c/3 from this route' }));
    h.server.change([mkRoute('main', ['a/1', 'b/2', 'c/3', 'e/5']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    expect(within(dlg).queryByText(/laid over the server order/)).toBeNull();
    expect(within(dlg).getByText(/applied to the server version/)).toBeInTheDocument();
  });

  it('Delete route is off while a save is in flight', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    const release = holdNextPut(h);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    await waitFor(() => expect(h.client.putRoute).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Delete route' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await act(async () => release());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete route' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
  });

  it('Keep mine is not styled as the safe default', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: routes() });
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    h.server.change([mkRoute('main', ['c/3', 'b/2', 'a/1']), mkRoute('fast', ['d/4'])]);
    await user.click(screen.getByRole('button', { name: 'Save route order' }));
    const dlg = await screen.findByRole('dialog', { name: /config changed/ });
    expect(
      within(dlg).getByRole('button', { name: /^Save my changes on the server/ }),
    ).toHaveAttribute('data-variant', 'danger');
  });
});
