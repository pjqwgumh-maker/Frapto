// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '@frapto/api-client';
import i18n from '../../i18n';
import { ProviderForm } from './ProviderForm';
import { apiError, mkProvider, problem, renderProviders } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => vi.unstubAllEnvs());

const props = () => ({ onBack: vi.fn(), onChanged: vi.fn() });

async function fillBasics(u: ReturnType<typeof userEvent.setup>, id = 'groq') {
  await u.type(screen.getByLabelText('Name'), id);
  await u.type(screen.getByLabelText(/Address/), 'https://api.groq.com/openai/v1');
  const pick = await screen.findByLabelText('Add a key to this provider');
  await screen.findByRole('option', { name: /groq-main/ });
  await u.selectOptions(pick, screen.getByRole('option', { name: /groq-main/ }));
}

describe('ProviderForm', () => {
  it('shows only the fields the type needs', async () => {
    vi.stubEnv('VITE_FRAPTO_E2E', '1');
    renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    expect(screen.getByText(/Required for this type/)).toBeInTheDocument();
    await u.selectOptions(screen.getByLabelText('Type'), 'anthropic');
    expect(screen.getByText('Leave empty to use the standard address.')).toBeInTheDocument();
    expect(screen.queryByText(/Required for this type/)).not.toBeInTheDocument();
    await u.selectOptions(screen.getByLabelText('Type'), 'fake');
    expect(screen.queryByLabelText(/Address/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
  });

  it('has no input that accepts a key value', async () => {
    renderProviders(<ProviderForm {...props()} />);
    await screen.findByRole('option', { name: /groq-main/ });
    const inputs = Array.from(document.querySelectorAll('input,textarea'));
    expect(inputs.length).toBeGreaterThan(0);
    for (const i of inputs) {
      expect(i.getAttribute('type') ?? 'text').not.toBe('password');
      expect(`${i.getAttribute('name')} ${i.id}`.toLowerCase()).not.toMatch(/secret|value|token/);
    }
    expect(screen.queryByLabelText(/value/i)).not.toBeInTheDocument();
  });

  it('saves then tests and shows the probe result inline', async () => {
    const h = renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    await waitFor(() => expect(h.client.testProvider).toHaveBeenCalledWith('groq'));
    expect(h.client.createProvider).toHaveBeenCalledWith({
      id: 'groq',
      type: 'openai-compat',
      base_url: 'https://api.groq.com/openai/v1',
      keys: ['keychain:groq-main'],
    });
    expect(await screen.findByText('Reachable')).toBeInTheDocument();
    expect(screen.getByText('Models: 24')).toBeInTheDocument();
    expect(screen.getByText('Saved groq.')).toBeInTheDocument();
    // creating is over: the name is now fixed
    expect(screen.getByLabelText('Name')).toBeDisabled();
  });

  it.each([
    ['auth', 'Key rejected', 'Check the key value, then save again.'],
    ['rate_limited', 'Rate limited', 'The provider is limiting requests'],
    ['unreachable', 'Provider did not answer', 'The address did not answer.'],
  ])(
    'keeps the provider when the test fails (%s) and explains the fix',
    async (cls, label, fix) => {
      const h = renderProviders(<ProviderForm {...props()} />, {
        client: {
          testProvider: vi.fn(async () => ({
            ok: false,
            kind: 'list_models',
            models: 0,
            latency_ms: 80,
            class: cls,
            keys: [{ ok: false, class: cls, name: 'groq-main', ref: 'keychain:groq-main' }],
          })),
        },
      });
      const u = userEvent.setup();
      await fillBasics(u);
      await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
      expect(await screen.findByText(label)).toBeInTheDocument();
      expect(screen.getByText(new RegExp(fix))).toBeInTheDocument();
      expect(screen.getByText(/The provider stays saved/)).toBeInTheDocument();
      expect(h.client.createProvider).toHaveBeenCalledTimes(1);
      expect(h.client.deleteProvider).not.toHaveBeenCalled();
      // saving again edits the same provider
      await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
      await waitFor(() => expect(h.client.putProvider).toHaveBeenCalledTimes(1));
      expect(h.client.putProvider.mock.calls[0]?.[0]).toBe('groq');
    },
  );

  it('shows 422 problems next to the right field without echoing input', async () => {
    renderProviders(<ProviderForm {...props()} />, {
      client: {
        createProvider: vi.fn(async () => {
          throw problem('base_url', 'must be an http or https address');
        }),
      },
    });
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    const msg = await screen.findByText('must be an http or https address');
    const field = screen.getByLabelText(/Address/);
    expect(field.getAttribute('aria-describedby')).toContain(msg.id);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(document.body)
        .queryAllByRole('alert')
        .map((a) => a.textContent)
        .join('|'),
    ).not.toContain('api.groq.com');
  });

  it('id pattern is validated before submit', async () => {
    const h = renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    await u.type(screen.getByLabelText('Name'), '-bad name');
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    expect(await screen.findByText(/Start with a letter or digit/)).toBeInTheDocument();
    expect(h.client.createProvider).not.toHaveBeenCalled();
  });

  it('requires an address for openai-compat before submit', async () => {
    const h = renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    await u.type(screen.getByLabelText('Name'), 'groq');
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    expect(await screen.findByText('Enter the address of the service.')).toBeInTheDocument();
    expect(h.client.createProvider).not.toHaveBeenCalled();
  });

  it('says the name is taken on 409', async () => {
    renderProviders(<ProviderForm {...props()} />, {
      client: {
        createProvider: vi.fn(async () => {
          throw apiError(409, 'already_exists');
        }),
      },
    });
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    expect(await screen.findByText(/already exists/)).toBeInTheDocument();
  });

  it('treats a lost answer as unknown and reads the list again', async () => {
    const p = props();
    renderProviders(<ProviderForm {...p} />, {
      client: {
        createProvider: vi.fn(async () => {
          throw new NetworkError('network error');
        }),
      },
    });
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    expect(await screen.findByText(/Saving may or may not have happened/)).toBeInTheDocument();
    expect(p.onChanged).toHaveBeenCalled();
  });

  it('edits with the etag it was opened at and keeps headers it has no field for', async () => {
    const h = renderProviders(
      <ProviderForm
        {...props()}
        editing={mkProvider('groq', { headers: { 'x-team': 'keychain:team' } })}
        etag={'"e1"'}
      />,
    );
    const u = userEvent.setup();
    expect(screen.getByLabelText('Name')).toBeDisabled();
    const addr = screen.getByLabelText(/Address/);
    await u.clear(addr);
    await u.type(addr, 'https://other.example/v1');
    await u.click(screen.getByRole('button', { name: 'Save provider and check connection' }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalled());
    const [id, req, etag] = h.client.putProvider.mock.calls[0] as [
      string,
      Record<string, unknown>,
      string,
    ];
    expect(id).toBe('groq');
    expect(etag).toBe('"e1"');
    expect(req['headers']).toEqual({ 'x-team': 'keychain:team' });
    expect(req['base_url']).toBe('https://other.example/v1');
  });

  it('removes a chosen key and offers the rest', async () => {
    renderProviders(<ProviderForm {...props()} editing={mkProvider('groq')} etag={'"e1"'} />);
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Remove groq-main' }));
    expect(screen.getByText('No key chosen yet.')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /groq-main/ })).toBeInTheDocument();
  });

  it('has an option to store a new key that opens the add dialog', async () => {
    renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    const pick = await screen.findByLabelText('Add a key to this provider');
    await screen.findByRole('option', { name: /groq-main/ });
    await u.selectOptions(pick, screen.getByRole('option', { name: 'Store a new key…' }));
    expect(screen.getByRole('dialog', { name: 'Add a key' })).toBeInTheDocument();
  });
});
