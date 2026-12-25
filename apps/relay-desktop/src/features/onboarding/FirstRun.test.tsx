// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import { Link, Route, Routes } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { DashboardScreen } from '../dashboard/DashboardScreen';
import { resetLampBoot } from '../dashboard/lampBoot';
import { apiError, health, log, mkKey, mkProvider, mkRoute, renderApp } from '../test/testkit';
import { FirstRun } from './FirstRun';
import { SetupStoreProvider } from './setupStore';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  resetLampBoot();
  localStorage.clear();
});

describe('FirstRun', () => {
  it('shows step 1 when everything is empty', async () => {
    renderApp(<FirstRun />);
    const steps = await screen.findByRole('list', { name: 'First setup, four steps' });
    const items = within(steps).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveAttribute('aria-current', 'step');
    expect(
      within(items[0] as HTMLElement).getByRole('button', { name: 'Add a key' }),
    ).toBeEnabled();
    // later steps say they wait; they offer no button yet
    expect(within(items[1] as HTMLElement).queryByRole('button')).toBeNull();
    expect(within(items[1] as HTMLElement).getByText('Waiting')).toBeInTheDocument();
    expect(within(items[0] as HTMLElement).getByText('Next')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
  });

  it('marks done steps with a word, not only a shape', async () => {
    renderApp(<FirstRun />, { keys: [mkKey('groq')], providers: [mkProvider('groq')] });
    const items = within(
      await screen.findByRole('list', { name: 'First setup, four steps' }),
    ).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).getByText('Done')).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText('Done')).toBeInTheDocument();
    expect(items[2]).toHaveAttribute('aria-current', 'step');
    expect(items[0]).not.toHaveAttribute('aria-current');
  });

  it('advances as server state changes (via events)', async () => {
    const h = renderApp(<FirstRun />);
    await screen.findByRole('button', { name: 'Add a key' });
    h.state.keys = [mkKey('groq')];
    h.emit({ seq: 1, ts: 'x', type: 'key.state_changed', data: {} } as never);
    expect(await screen.findByRole('button', { name: 'Add a provider' })).toBeInTheDocument();
    h.state.providers = [mkProvider('groq')];
    h.emit({ seq: 2, ts: 'x', type: 'config.reloaded', data: {} } as never);
    expect(await screen.findByRole('button', { name: 'Create route' })).toBeInTheDocument();
    h.state.routes = [mkRoute('main')];
    h.emit({ seq: 3, ts: 'x', type: 'config.reloaded', data: {} } as never);
    expect(await screen.findByRole('button', { name: 'Send a test chat' })).toBeInTheDocument();
  });

  it('each step opens the existing dialog', async () => {
    const user = userEvent.setup();
    const h = renderApp(<FirstRun />);
    await user.click(await screen.findByRole('button', { name: 'Add a key' }));
    const keyDialog = await screen.findByRole('dialog', { name: 'Add a key' });
    expect(within(keyDialog).getByLabelText('Key value')).toBeInTheDocument();
    await user.click(within(keyDialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    h.state.keys = [mkKey('groq')];
    h.emit({ seq: 1, ts: 'x', type: 'key.state_changed', data: {} } as never);
    await user.click(await screen.findByRole('button', { name: 'Add a provider' }));
    expect(await screen.findByRole('heading', { name: 'Add a provider' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Back to providers|Back/ }));
    h.state.providers = [mkProvider('groq')];
    h.emit({ seq: 2, ts: 'x', type: 'config.reloaded', data: {} } as never);

    await user.click(await screen.findByRole('button', { name: 'Create route' }));
    expect(await screen.findByRole('dialog', { name: 'Create a route' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    h.state.routes = [mkRoute('main')];
    h.emit({ seq: 3, ts: 'x', type: 'config.reloaded', data: {} } as never);

    await user.click(await screen.findByRole('button', { name: 'Send a test chat' }));
    expect(h.path()).toBe('/test');
  });

  it('has no stored progress: localStorage unchanged', async () => {
    const h = renderApp(<FirstRun />);
    await screen.findByRole('button', { name: 'Add a key' });
    h.state.keys = [mkKey('groq')];
    h.emit({ seq: 1, ts: 'x', type: 'key.state_changed', data: {} } as never);
    await screen.findByRole('button', { name: 'Add a provider' });
    expect(Object.keys(localStorage)).toEqual([]);
    expect(Object.keys(sessionStorage)).toEqual([]);
  });

  it('does not block a keyless provider: the key step is done once a provider exists', async () => {
    renderApp(<FirstRun />, { providers: [mkProvider('local')] });
    const items = within(
      await screen.findByRole('list', { name: 'First setup, four steps' }),
    ).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).getByText('Done')).toBeInTheDocument();
    expect(items[2]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('button', { name: 'Create route' })).toBeEnabled();
  });

  it('lets the user skip the key step on purpose, and says it was skipped', async () => {
    renderApp(<FirstRun />);
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'My provider needs no key' }));
    expect(await screen.findByRole('button', { name: 'Add a provider' })).toBeInTheDocument();
    const items = screen
      .getAllByRole('listitem')
      .filter((li) => li.classList.contains('setup-step'));
    expect(within(items[0] as HTMLElement).getByText('Skipped')).toBeInTheDocument();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it('shows nothing step-like while the server state is still loading', () => {
    renderApp(<FirstRun />);
    expect(screen.queryByRole('button', { name: 'Add a provider' })).toBeNull();
  });
});

describe('Dashboard gate', () => {
  it('replaces the dashboard when there are no providers and no routes', async () => {
    renderApp(<DashboardScreen />, { health: health({ providers: [], routes: [] }) });
    expect(
      await screen.findByRole('list', { name: 'First setup, four steps' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Recent requests')).toBeNull();
  });

  it('stays after the first provider appears, until setup is done', async () => {
    const h = renderApp(<DashboardScreen />, { health: health({ providers: [], routes: [] }) });
    await screen.findByRole('button', { name: 'Add a key' });
    h.state.keys = [mkKey('groq')];
    h.state.providers = [mkProvider('groq')];
    h.client['healthDeep']?.mockResolvedValue(health());
    h.emit({ seq: 1, ts: 'x', type: 'config.reloaded', data: {} } as never);
    expect(await screen.findByRole('button', { name: 'Create route' })).toBeInTheDocument();
    h.state.routes = [mkRoute('main')];
    h.state.logs = [log('r1')];
    h.emit({ seq: 2, ts: 'x', type: 'config.reloaded', data: {} } as never);
    h.emit({ seq: 3, ts: 'x', type: 'request.completed', data: log('r1') } as never);
    await waitFor(() => {
      expect(screen.getByText('Recent requests')).toBeInTheDocument();
      expect(screen.queryByRole('list', { name: 'First setup, four steps' })).toBeNull();
    });
    // Re-entry: the user deletes everything later. The relay is empty again, so setup begins again.
    h.state.keys = [];
    h.state.providers = [];
    h.state.routes = [];
    h.state.logs = [];
    h.client['healthDeep']?.mockResolvedValue(health({ providers: [], routes: [] }));
    h.emit({ seq: 4, ts: 'x', type: 'config.reloaded', data: {} } as never);
    h.emit({ seq: 5, ts: 'x', type: 'request.completed', data: log('r2') } as never);
    expect(await screen.findByRole('button', { name: 'Add a key' })).toBeInTheDocument();
  });

  it('keeps first run when the user leaves the dashboard and comes back', async () => {
    const h = renderApp(
      <SetupStoreProvider>
        <Routes>
          <Route index element={<DashboardScreen />} />
          <Route path="away" element={<Link to="/">Back to the dashboard</Link>} />
        </Routes>
        <Link to="/away">Leave</Link>
      </SetupStoreProvider>,
      { health: health({ providers: [], routes: [] }) },
    );
    await screen.findByRole('button', { name: 'Add a key' });
    // a provider is added elsewhere; the relay is no longer empty
    h.state.providers = [mkProvider('groq')];
    h.client['healthDeep']?.mockResolvedValue(health());
    await h.qc.invalidateQueries();
    await screen.findByRole('button', { name: 'Create route' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('link', { name: 'Leave' }));
    await user.click(await screen.findByRole('link', { name: 'Back to the dashboard' }));
    expect(await screen.findByRole('button', { name: 'Create route' })).toBeInTheDocument();
    expect(screen.queryByText('Recent requests')).toBeNull();
  });

  it('shows a neutral loading note while the health read is pending (no dashboard flash)', async () => {
    renderApp(<DashboardScreen />, { health: 'pending' });
    expect(await screen.findByText("Reading Relay's state")).toBeInTheDocument();
    expect(screen.queryByText('Recent requests')).toBeNull();
    expect(screen.queryByRole('list', { name: 'First setup, four steps' })).toBeNull();
  });

  it('a failed health read is not mistaken for an empty relay', async () => {
    renderApp(<DashboardScreen />, { health: new Error('boom') });
    expect(await screen.findByText('Recent requests')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'First setup, four steps' })).toBeNull();
    expect(screen.queryByTestId('first-run')).toBeNull();
  });

  it('names a broken config file when setup cannot read the lists (422 invalid_config)', async () => {
    renderApp(<DashboardScreen />, {
      health: health({ providers: [], routes: [] }),
      listError: apiError(422, 'invalid_config'),
    });
    expect(await screen.findByText("Relay's config file has a problem")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the config editor' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(screen.queryByText("Relay's state could not be read")).toBeNull();
  });

  it('names a broken config file when the dashboard state read answers 422 invalid_config', async () => {
    renderApp(<DashboardScreen />, { health: apiError(422, 'invalid_config') });
    expect(await screen.findByText("Relay's config file has a problem")).toBeInTheDocument();
    expect(screen.queryByText("Relay's state could not be read")).toBeNull();
  });

  it('is not shown for a hand-edited config that has routes but no providers', async () => {
    renderApp(<DashboardScreen />, { health: health({ providers: [] }) });
    await screen.findByText('Recent requests');
    expect(screen.queryByRole('list', { name: 'First setup, four steps' })).toBeNull();
  });

  it('is not shown when providers exist', async () => {
    renderApp(<DashboardScreen />, { providers: [mkProvider('groq')], logs: [log('a')] });
    await screen.findByText('groq-main');
    expect(screen.queryByRole('list', { name: 'First setup, four steps' })).toBeNull();
  });
});
