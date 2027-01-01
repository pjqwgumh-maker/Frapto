// SPDX-License-Identifier: Apache-2.0
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantEntryContext } from '../../app/shell/assistantEntry';
import en from '../../i18n/en.json';
import i18n from '../../i18n';
import { DashboardScreen } from './DashboardScreen';
import { resetLampBoot } from './lampBoot';
import { health, key, log, renderDash } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  resetLampBoot();
});

describe('DashboardScreen', () => {
  it('has no big-number headline: two sections and a routes line', async () => {
    renderDash(<DashboardScreen />, { logs: [log('a')] });
    await screen.findByText('groq-main');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Recent requests',
      'Keys',
      'Routes',
    ]);
    expect(screen.getByText('1 of 2 targets are paused by their breaker.')).toBeInTheDocument();
  });

  it('warns when the hand-edited config is not in force', async () => {
    renderDash(<DashboardScreen />, {
      health: health({ config: { etag: 'b', active_etag: 'a', in_sync: false } }),
    });
    await screen.findByText('The edited config file is not valid');
  });

  it('does not warn when the config is in sync', async () => {
    renderDash(<DashboardScreen />);
    await screen.findByText('groq-main');
    expect(screen.queryByText('The edited config file is not valid')).toBeNull();
  });

  it('offers to read again when the state cannot be read', async () => {
    const h = renderDash(<DashboardScreen />, { health: null });
    await screen.findByText("Relay's state could not be read");
    h.client.healthDeep.mockResolvedValue(health());
    await userEvent.click(screen.getByRole('button', { name: 'Read the state again' }));
    await screen.findByText('groq-main');
  });

  it('says Paused, not Unreachable, when the only key is cooling down', async () => {
    renderDash(<DashboardScreen />, {
      health: health({
        providers: [
          {
            id: 'solo',
            type: 'openai',
            category: 'chat',
            status: 'down',
            keys: [
              key('k1', 'solo-key', 'cooling', {
                until: new Date(Date.now() + 60_000).toISOString(),
              }),
            ],
          },
        ],
      }),
    });
    await screen.findByText('solo-key');
    expect(screen.queryByText('Unreachable')).toBeNull();
    expect(screen.getAllByText('Paused').length).toBeGreaterThan(0);
  });

  it('a cooling key beside a rejected one is not "Paused": the rejection stays visible', async () => {
    renderDash(<DashboardScreen />, {
      health: health({
        providers: [
          {
            id: 'mixed',
            type: 'openai',
            category: 'chat',
            status: 'down',
            keys: [
              key('k1', 'cool-key', 'cooling', {
                until: new Date(Date.now() + 60_000).toISOString(),
              }),
              key('k2', 'bad-key', 'invalid'),
            ],
          },
        ],
      }),
    });
    await screen.findByText('bad-key');
    expect(screen.queryByText('Paused')).toBeNull();
    expect(screen.getAllByText('Key rejected').length).toBeGreaterThan(0);
  });

  it('a down provider with no keys, or a degraded one with a cooling key, is not "Paused"', async () => {
    renderDash(<DashboardScreen />, {
      health: health({
        providers: [
          { id: 'nokeys', type: 'openai', category: 'chat', status: 'down', keys: [] },
          {
            id: 'half',
            type: 'openai',
            category: 'chat',
            status: 'degraded',
            keys: [
              key('k1', 'only-key', 'cooling', {
                until: new Date(Date.now() + 60_000).toISOString(),
              }),
            ],
          },
        ],
      }),
    });
    await screen.findByText('only-key');
    expect(screen.queryByText('Paused')).toBeNull();
  });

  it('still says Unreachable when the provider is down for another reason', async () => {
    renderDash(<DashboardScreen />, {
      health: health({
        providers: [
          {
            id: 'solo',
            type: 'openai',
            category: 'chat',
            status: 'down',
            keys: [key('k1', 'solo-key', 'ok')],
          },
        ],
      }),
    });
    await screen.findByText('solo-key');
    expect(screen.getByText('Unreachable')).toBeInTheDocument();
  });

  it('links the invalid-config banner to the settings editor', async () => {
    const h = renderDash(<DashboardScreen />, {
      health: health({ config: { etag: 'b', active_etag: 'a', in_sync: false } }),
    });
    await userEvent.click(await screen.findByRole('link', { name: 'Open the config editor' }));
    expect(h.path()).toBe('/settings');
  });
});

describe('DashboardScreen: ask the assistant why the config is not in force', () => {
  const bad = health({ config: { etag: 'b', active_etag: 'a', in_sync: false } });

  it('the sync warning offers to have the cause looked into, for the config', async () => {
    const open = vi.fn();
    renderDash(
      <AssistantEntryContext.Provider value={open}>
        <DashboardScreen />
      </AssistantEntryContext.Provider>,
      { health: bad },
    );
    await screen.findByText('The edited config file is not valid');
    // the way out that fixes it stays first
    expect(screen.getByRole('link', { name: en['dashboard.sync.action'] })).toBeVisible();
    await userEvent.click(
      screen.getByRole('button', { name: en['assistant.entry.dashboard.button'] }),
    );
    expect(open).toHaveBeenCalledWith({
      question: en['assistant.entry.dashboard.question'],
      scope: { kind: 'config' },
    });
  });

  it('is not offered while the config is in sync, or without an assistant', async () => {
    const open = vi.fn();
    renderDash(
      <AssistantEntryContext.Provider value={open}>
        <DashboardScreen />
      </AssistantEntryContext.Provider>,
    );
    await screen.findByText('groq-main');
    expect(
      screen.queryByRole('button', { name: en['assistant.entry.dashboard.button'] }),
    ).toBeNull();
  });

  it('draws nothing extra without an assistant', async () => {
    renderDash(<DashboardScreen />, { health: bad });
    await screen.findByText('The edited config file is not valid');
    expect(
      screen.queryByRole('button', { name: en['assistant.entry.dashboard.button'] }),
    ).toBeNull();
  });
});
