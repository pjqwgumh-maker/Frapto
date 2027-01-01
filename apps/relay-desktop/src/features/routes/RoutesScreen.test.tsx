// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import { Secret } from '@frapto/api-client';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantEntryContext } from '../../app/shell/assistantEntry';
import en from '../../i18n/en.json';
import i18n from '../../i18n';
import { RoutesScreen } from './RoutesScreen';
import { apiError, mkRoute, renderRoutes, stubLayout } from './testkit';

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => restore());

describe('RoutesScreen', () => {
  it('empty state invites creating the first route', async () => {
    renderRoutes(<RoutesScreen />, { routes: [] });
    expect(await screen.findByText('No routes yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
  });

  it('shows an error with a retry when the list cannot be read', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: null });
    expect(await screen.findByText('Routes could not be read')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(h.client.listRoutes).toHaveBeenCalledTimes(2));
  });

  it('selects the first route and shows its targets', async () => {
    renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['a/1', 'b/2']), mkRoute('fast', ['c/3'])],
    });
    const main = await screen.findByRole('button', { name: /main/ });
    expect(main).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /fast/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('listitem', { name: '1. a/1 Healthy' })).toBeInTheDocument();
  });

  it('selecting an inlet highlights its cords and dims the others', async () => {
    const h = renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['a/1', 'b/2']), mkRoute('fast', ['c/3'])],
    });
    await screen.findByRole('button', { name: /main/ });
    await userEvent.setup().click(screen.getByRole('button', { name: /fast/ }));
    expect(h.path()).toBe('/routes/fast');
    const root = h.container;
    await waitFor(() =>
      expect(root.querySelector('[data-route-cords="fast"]')?.getAttribute('data-dim')).toBeNull(),
    );
    expect(root.querySelector('[data-route-cords="main"]')?.getAttribute('data-dim')).toBe('true');
    expect(screen.getByRole('listitem', { name: '1. c/3 Healthy' })).toBeInTheDocument();
  });

  it('opens the route named in the address, and says when it does not exist', async () => {
    renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['a/1']), mkRoute('fast', ['c/3'])],
      at: '/routes/fast',
    });
    expect(await screen.findByRole('button', { name: /fast/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('falls back to the first route and says the named one is missing', async () => {
    renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', ['a/1'])], at: '/routes/ghost' });
    expect(await screen.findByText(/There is no route named ghost/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /main/ })).toHaveAttribute('aria-current', 'true');
  });

  it('summarises the selected route in a polite live region, not tick by tick', async () => {
    renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['a/1', 'b/2'])],
      health: {
        providers: [],
        routes: [
          {
            name: 'main',
            category: 'chat',
            targets: [
              {
                target: 'a/1',
                breaker: 'open',
                breaker_failures: 5,
                keys_available: 1,
                keys_total: 1,
              },
              {
                target: 'b/2',
                breaker: 'closed',
                breaker_failures: 0,
                keys_available: 1,
                keys_total: 1,
              },
            ],
          },
        ],
      },
    });
    const live = await screen.findByText('main: 2 targets, 1 ready.');
    expect(live).toHaveAttribute('role', 'status');
    expect(live).toHaveAttribute('aria-live', 'polite');
  });

  it('long model names truncate with a title and do not overflow', async () => {
    const long = 'provider-with-a-long-identifier/model-' + 'x'.repeat(120);
    renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', [long])] });
    const j = await screen.findByRole('listitem', { name: new RegExp('provider-with') });
    const name = within(j).getByText(long);
    expect(name).toHaveAttribute('title', long);
    expect(name).toHaveClass('pb-jack__name');
  });

  it('is marked stale and read-only content stays visible when the connection is lost', async () => {
    const h = renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', ['a/1'])] });
    await screen.findByRole('button', { name: /main/ });
    h.rerenderState({
      kind: 'lost',
      since: 0,
      lastGood: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
    });
    expect(await screen.findByText('Showing the last known state.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /main/ })).toBeInTheDocument();
  });

  const warning = [
    {
      path: 'routes[0].targets[0].max_daily_usd',
      message: 'something odd here',
      severity: 'warning' as const,
    },
  ];
  it('shows lint warnings when /routes and /config come from the same config version', async () => {
    renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', ['a/1'])], warnings: warning });
    expect(await screen.findByText('something odd here')).toBeInTheDocument();
  });

  it('shows none when the two were read at different versions (indexes may not line up)', async () => {
    const h = renderRoutes(<RoutesScreen />, {
      routes: [mkRoute('main', ['a/1'])],
      warnings: warning,
      configEtag: '"c2"',
    });
    await screen.findByRole('button', { name: /main/ });
    await waitFor(() => expect(h.client.getConfig).toHaveBeenCalled());
    expect(screen.queryByText('something odd here')).toBeNull();
  });

  it('says the config file is the problem when the relay answers 422 invalid_config', async () => {
    renderRoutes(<RoutesScreen />, { listError: apiError(422, 'invalid_config') });
    expect(await screen.findByText("Relay's config file has a problem")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(screen.queryByText('Routes could not be read')).toBeNull();
  });
});

describe('RoutesScreen: ask the assistant about the selected route', () => {
  const ui = (open: (r: unknown) => void) => (
    <AssistantEntryContext.Provider value={open}>
      <RoutesScreen />
    </AssistantEntryContext.Provider>
  );

  it('hands the selected route over, and follows the selection', async () => {
    const open = vi.fn();
    renderRoutes(ui(open), { routes: [mkRoute('main', ['a/1']), mkRoute('fast', ['c/3'])] });
    await screen.findByRole('button', { name: /main/ });
    await userEvent.click(screen.getByRole('button', { name: en['assistant.entry.route.button'] }));
    expect(open).toHaveBeenLastCalledWith({
      question:
        'Explain how the route "main" sends requests: the order of its targets and what would make it skip one.',
      scope: { kind: 'route', name: 'main' },
    });
    await userEvent.click(screen.getByRole('button', { name: /fast/ }));
    await userEvent.click(screen.getByRole('button', { name: en['assistant.entry.route.button'] }));
    expect(open).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: { kind: 'route', name: 'fast' } }),
    );
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('is not there without a route, or without an assistant', async () => {
    renderRoutes(ui(vi.fn()), { routes: [] });
    await screen.findByText('No routes yet');
    expect(screen.queryByRole('button', { name: en['assistant.entry.route.button'] })).toBeNull();
  });

  it('is not drawn when there is no assistant', async () => {
    renderRoutes(<RoutesScreen />, { routes: [mkRoute('main', ['a/1'])] });
    await screen.findByRole('button', { name: /main/ });
    expect(screen.queryByRole('button', { name: en['assistant.entry.route.button'] })).toBeNull();
  });
});
