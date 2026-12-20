// SPDX-License-Identifier: Apache-2.0
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { DashboardScreen } from './DashboardScreen';
import { resetLampBoot } from './lampBoot';
import { health, log, renderDash } from './testkit';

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
});
