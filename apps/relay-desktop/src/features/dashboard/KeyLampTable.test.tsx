// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { KeyLampTable } from './KeyLampTable';
import { resetLampBoot } from './lampBoot';
import { health, key, renderDash } from './testkit';
import { Secret } from '@frapto/api-client';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  resetLampBoot();
});

const provider = (id: string, keys: ReturnType<typeof key>[]) => ({
  id,
  type: 'openai',
  category: 'chat',
  status: 'ok' as const,
  keys,
});

describe('KeyLampTable', () => {
  it('shows state label + shape for ok/cooling/invalid/disabled', async () => {
    const h = health({
      providers: [
        provider('p', [
          key('1', 'k-ok', 'ok'),
          key('2', 'k-cool', 'cooling', { until: new Date(Date.now() + 90_000).toISOString() }),
          key('3', 'k-bad', 'invalid'),
          key('4', 'k-off', 'disabled'),
        ]),
      ],
    });
    const { container } = renderDash(<KeyLampTable />, { health: h });
    await screen.findByText('k-ok');
    const row = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;
    expect(within(row('k-ok')).getByText('Healthy')).toBeInTheDocument();
    expect(within(row('k-cool')).getByText('Cooling down')).toBeInTheDocument();
    expect(within(row('k-bad')).getByText('Key rejected')).toBeInTheDocument();
    expect(within(row('k-off')).getByText('Turned off')).toBeInTheDocument();
    const shapes = [...container.querySelectorAll('tr[data-state] .fr-lamp__shape')].map((s) =>
      s.getAttribute('data-shape'),
    );
    expect(shapes).toEqual(['solid', 'half', 'cross', 'ring']);
  });

  it('puts keys under their provider with failures and last error class', async () => {
    renderDash(<KeyLampTable />);
    const row = (await screen.findByText('gemini-free-1')).closest('tr') as HTMLElement;
    expect(within(row).getByText('3')).toBeInTheDocument();
    expect(within(row).getByText('rate_limited')).toBeInTheDocument();
    const group = screen
      .getByText('gemini', { selector: '.dash-keys__pid' })
      .closest('th') as HTMLElement;
    expect(group).toHaveAttribute('scope', 'rowgroup');
    expect(group).toHaveTextContent(/Partly failing\s+gemini\s+gemini/);
  });

  it('updates a row on key.state_changed without refetching all', async () => {
    const h = renderDash(<KeyLampTable />);
    const row = (await screen.findByText('groq-main')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Healthy')).toBeInTheDocument();
    expect(h.client.healthDeep).toHaveBeenCalledTimes(1);
    h.emit({
      seq: 5,
      ts: '2026-12-20T09:31:00Z',
      type: 'key.state_changed',
      data: {
        key_id: 'key_1',
        provider_id: 'groq',
        name: 'groq-main',
        from: 'ok',
        to: 'cooling',
        until: new Date(Date.now() + 10 * 60_000).toISOString(),
        last_error_class: 'rate_limited',
      },
    });
    await waitFor(() => expect(within(row).getByText('Cooling down')).toBeInTheDocument());
    expect(within(row).getByText('rate_limited')).toBeInTheDocument();
    expect(h.client.healthDeep).toHaveBeenCalledTimes(1);
    // other rows are untouched
    const other = screen.getByText('gemini-free-2').closest('tr') as HTMLElement;
    expect(within(other).getByText('Healthy')).toBeInTheDocument();
  });

  it('shows cooldown remaining as minutes and not a ticking timer', async () => {
    const { container } = renderDash(<KeyLampTable />);
    const row = (await screen.findByText('gemini-free-1')).closest('tr') as HTMLElement;
    expect(within(row).getByText('in 6 minutes')).toBeInTheDocument();
    expect(container.querySelector('[role="timer"], time')).toBeNull();
  });

  it('says when a cooldown is about to end', async () => {
    renderDash(<KeyLampTable />, {
      health: health({
        providers: [
          provider('p', [
            key('2', 'k-cool', 'cooling', { until: new Date(Date.now() - 1000).toISOString() }),
          ]),
        ],
      }),
    });
    const row = (await screen.findByText('k-cool')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Any moment now')).toBeInTheDocument();
  });

  it('shows the stale style while the connection is lost', async () => {
    const { DashboardScreen } = await import('./DashboardScreen');
    const info = { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') };
    const h = renderDash(<DashboardScreen />, {
      state: { kind: 'online', info, stream: { state: 'open' } },
    });
    await screen.findByText('groq-main');
    expect(document.querySelector('.dash')).not.toHaveAttribute('data-stale');
    h.rerenderState({ kind: 'lost', info, reason: 'stream' } as never);
    expect(document.querySelector('.dash')).toHaveAttribute('data-stale', 'true');
    expect(screen.getByText('groq-main')).toBeInTheDocument(); // last values stay
  });

  it('invites adding a provider when there are none', async () => {
    const h = renderDash(<KeyLampTable />, { health: health({ providers: [] }) });
    await screen.findByText('No providers yet');
    await userEvent.click(screen.getByRole('button', { name: 'Add a provider' }));
    expect(h.path()).toBe('/providers');
  });

  it('keeps 12 keys with long names inside the table', async () => {
    const keys = Array.from({ length: 12 }, (_, i) =>
      key(`k${i}`, `a-very-long-key-name-for-the-free-tier-number-${i}-そして日本語の名前`, 'ok'),
    );
    renderDash(<KeyLampTable />, { health: health({ providers: [provider('p', keys)] }) });
    await screen.findAllByRole('row');
    expect(screen.getAllByRole('row')).toHaveLength(12 + 2); // header + provider + keys
  });
});
