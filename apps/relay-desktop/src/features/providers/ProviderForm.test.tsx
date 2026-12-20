// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '@frapto/api-client';
import i18n from '../../i18n';
import { ProviderForm } from './ProviderForm';
import { apiError, mkProvider, problem, renderProviders, res } from './testkit';
import { AdminApiError } from '@frapto/api-client';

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

const SAVE = 'Save provider and check connection';
const MARKER = '(redacted: not a secret reference)';

async function conflictSetup(
  theirs: Parameters<typeof mkProvider>[1],
  extra: Partial<Parameters<typeof renderProviders>[1] & object> = {},
) {
  const first = vi.fn(async () => {
    throw apiError(412, 'precondition_failed');
  });
  const h = renderProviders(
    <ProviderForm
      {...props()}
      editing={mkProvider('groq', { headers: { 'x-team': 'keychain:team' } })}
      etag={'"e1"'}
    />,
    {
      client: {
        putProvider: first,
        getProvider: vi.fn(async (id: string) => res(mkProvider(id, theirs), '"e9"')),
      },
      ...extra,
    },
  );
  const u = userEvent.setup();
  const addr = screen.getByLabelText(/Address/);
  await u.clear(addr);
  await u.type(addr, 'https://mine.example/v1');
  await u.click(screen.getByRole('button', { name: SAVE }));
  const dialog = await screen.findByRole('dialog', { name: /config changed/ });
  return { h, u, dialog };
}

describe('ProviderForm conflict: only my edits are re-applied', () => {
  it('keep mine carries the other writer headers and keys it never showed as mine', async () => {
    const { h, u, dialog } = await conflictSetup({
      base_url: 'https://theirs.example/v1',
      keys: ['keychain:their-new-key'],
      headers: { 'x-team': 'keychain:team-rotated', 'x-extra': 'env:EXTRA' },
      fake: { script: ['ok'] },
    });
    h.client.putProvider.mockImplementationOnce(async (id: string, r: never) =>
      res(mkProvider(id, r), '"e10"'),
    );
    await u.click(within(dialog).getByRole('button', { name: 'Save my change again' }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalledTimes(2));
    const [, req, etag] = h.client.putProvider.mock.calls[1] as [
      string,
      Record<string, unknown>,
      string,
    ];
    expect(etag).toBe('"e9"');
    expect(req['base_url']).toBe('https://mine.example/v1'); // the one thing I edited
    expect(req['keys']).toEqual(['keychain:their-new-key']); // not mine: theirs stays
    expect(req['headers']).toEqual({ 'x-team': 'keychain:team-rotated', 'x-extra': 'env:EXTRA' });
    expect(req['fake']).toEqual({ script: ['ok'] });
  });

  it('shows header names and references, and hides literal values', async () => {
    const { dialog } = await conflictSetup({
      headers: { 'x-team': 'keychain:team', 'x-note': 'literal-secret-text' },
      fake: { script: ['ok'] },
    });
    expect(within(dialog).getAllByText('x-team').length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('keychain:team').length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('x-note').length).toBeGreaterThan(0);
    expect(dialog.textContent).not.toContain('literal-secret-text');
    expect(within(dialog).getAllByText('hidden').length).toBeGreaterThan(0);
  });

  it('stays open and busy until the second save is answered', async () => {
    const { h, u, dialog } = await conflictSetup({ base_url: 'https://theirs.example/v1' });
    let done!: () => void;
    h.client.putProvider.mockImplementationOnce(
      (id: string, r: never) =>
        new Promise((resolve) => {
          done = () => resolve(res(mkProvider(id, r), '"e10"'));
        }),
    );
    await u.click(within(dialog).getByRole('button', { name: 'Save my change again' }));
    expect(screen.getByRole('dialog', { name: /config changed/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Use the server version' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    done();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('opens the dialog again on a second 412 with the newest version', async () => {
    const { h, u, dialog } = await conflictSetup({ base_url: 'https://theirs.example/v1' });
    h.client.putProvider.mockImplementationOnce(async () => {
      throw apiError(412, 'precondition_failed');
    });
    h.client.getProvider.mockImplementationOnce(async (id: string) =>
      res(mkProvider(id, { base_url: 'https://newer.example/v1' }), '"e11"'),
    );
    await u.click(within(dialog).getByRole('button', { name: 'Save my change again' }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalledTimes(2));
    const again = await screen.findByRole('dialog', { name: /config changed/ });
    expect(await within(again).findByText('https://newer.example/v1')).toBeInTheDocument();
    expect(within(again).queryByText('https://theirs.example/v1')).not.toBeInTheDocument();
  });

  it('says so when the provider was removed meanwhile', async () => {
    const h = renderProviders(
      <ProviderForm {...props()} editing={mkProvider('groq')} etag={'"e1"'} />,
      {
        client: {
          putProvider: vi.fn(async () => {
            throw apiError(412, 'precondition_failed');
          }),
          getProvider: vi.fn(async () => {
            throw apiError(404, 'not_found');
          }),
        },
      },
    );
    const u = userEvent.setup();
    await u.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText(/was removed meanwhile/)).toBeInTheDocument();
    expect(h.client.putProvider).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderForm refusals and hidden values', () => {
  it('shows a 422 problem that has no field (headers) in the banner', async () => {
    renderProviders(<ProviderForm {...props()} editing={mkProvider('groq')} etag={'"e1"'} />, {
      client: {
        putProvider: vi.fn(async () => {
          throw new AdminApiError({
            status: 422,
            type: 'invalid_config',
            message: 'the provider is not valid',
            problems: [
              {
                path: 'providers[0].headers.x-team',
                message: 'looks like a credential but is a literal',
              },
              { path: 'providers[0].base_url', message: 'must be http or https' },
            ],
          });
        }),
      },
    });
    await userEvent.setup().click(screen.getByRole('button', { name: SAVE }));
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('headers.x-team');
    expect(banner).toHaveTextContent('looks like a credential but is a literal');
    expect(screen.getByText('must be http or https')).toBeInTheDocument(); // still at its field
  });

  it('never sends the redaction marker: hidden headers block saving', async () => {
    const h = renderProviders(
      <ProviderForm
        {...props()}
        editing={mkProvider('groq', { headers: { 'x-api-token': MARKER } })}
        etag={'"e1"'}
      />,
    );
    expect(screen.getByText('This provider holds values Relay hides')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    expect(h.client.putProvider).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('redacted: not a secret');
  });

  it('a hidden address must be typed again and the marker is not an input value', async () => {
    const h = renderProviders(
      <ProviderForm
        {...props()}
        editing={mkProvider('groq', { base_url: MARKER })}
        etag={'"e1"'}
      />,
    );
    const addr = screen.getByLabelText(/Address/);
    expect(addr).toHaveValue('');
    const u = userEvent.setup();
    await u.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText(/hides the current address/)).toBeInTheDocument();
    expect(h.client.putProvider).not.toHaveBeenCalled();
    await u.type(addr, 'https://clean.example/v1');
    await u.click(screen.getByRole('button', { name: SAVE }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalled());
    const req = h.client.putProvider.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(req['base_url']).toBe('https://clean.example/v1');
  });

  it('tells how many key entries are not shown and will be removed', async () => {
    renderProviders(
      <ProviderForm
        {...props()}
        editing={mkProvider('groq', { keys: ['keychain:groq-main', MARKER] })}
        etag={'"e1"'}
      />,
    );
    expect(screen.getByText(/1 key entry is not a reference/)).toBeInTheDocument();
  });

  it('refuses credentials in the address before anything is sent and never repeats them', async () => {
    const h = renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    await u.type(screen.getByLabelText('Name'), 'groq');
    await u.type(screen.getByLabelText(/Address/), 'https://me:hunter2@api.example.com/v1');
    await u.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText(/must not contain user:password@/)).toBeInTheDocument();
    expect(h.client.createProvider).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('hunter2');
  });
});

describe('ProviderForm unknown outcomes', () => {
  it.each([
    ['create', undefined],
    ['update', mkProvider('groq')],
  ])('504 on %s is an unknown outcome, not "not saved"', async (_n, editing) => {
    const p = props();
    const fail = vi.fn(async () => {
      throw apiError(504, 'gateway_timeout');
    });
    renderProviders(<ProviderForm {...p} editing={editing} etag={editing ? '"e1"' : undefined} />, {
      client: { createProvider: fail, putProvider: fail },
    });
    const u = userEvent.setup();
    if (!editing) await fillBasics(u);
    await u.click(screen.getByRole('button', { name: SAVE }));
    expect(await screen.findByText(/Saving may or may not have happened/)).toBeInTheDocument();
    expect(screen.queryByText('The provider was not saved')).not.toBeInTheDocument();
    expect(p.onChanged).toHaveBeenCalled();
  });

  it('a 409 after an unknown outcome offers to open the provider as an edit', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(apiError(504, 'gateway_timeout'))
      .mockRejectedValueOnce(apiError(409, 'already_exists'));
    const h = renderProviders(<ProviderForm {...props()} />, {
      client: {
        createProvider: create,
        getProvider: vi.fn(async (id: string) => res(mkProvider(id), '"e5"')),
      },
    });
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: SAVE }));
    await screen.findByText(/Saving may or may not have happened/);
    await u.click(screen.getByRole('button', { name: SAVE }));
    expect(
      await screen.findByText(/your earlier attempt may have gone through/),
    ).toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Open it as an edit' }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toBeDisabled());
    await u.click(screen.getByRole('button', { name: SAVE }));
    await waitFor(() => expect(h.client.putProvider).toHaveBeenCalled());
    expect(h.client.putProvider.mock.calls[0]?.[2]).toBe('"e5"');
  });

  it('moves focus to the result when a save has been checked', async () => {
    renderProviders(<ProviderForm {...props()} />);
    const u = userEvent.setup();
    await fillBasics(u);
    await u.click(screen.getByRole('button', { name: SAVE }));
    const heading = await screen.findByRole('heading', { name: 'Saved groq.' });
    await waitFor(() => expect(heading).toHaveFocus());
  });
});
