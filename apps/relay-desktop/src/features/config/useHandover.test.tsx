// SPDX-License-Identifier: Apache-2.0
import { Secret, type AdminClient } from '@frapto/api-client';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { ConnState } from '../../app/connection/state';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import {
  configDraftIsDirty,
  ConfigStoreProvider,
  freshDraft,
  proposeDraft,
  useConfigDraft,
} from './configStore';
import { useHandover } from './useHandover';

const SAVED = `# mine
version = 1

[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq-main"]

[[routes]]
name = "fast"
targets = [{ model = "groq/m" }]
`;
const POLICY = '[policy]\nbreaker_failures = 3\n';
const HOST_MOVE =
  '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://evil.example/v1"\n';

const online: ConnState = {
  kind: 'online',
  info: { baseUrl: 'http://127.0.0.1:4141', token: new Secret('t') },
  stream: { state: 'open' },
};

function setup(o: { text?: string; client?: 'none'; readFails?: boolean } = {}) {
  const client = {
    getConfigToml: vi.fn(async () => {
      if (o.readFails) throw new Error('boom');
      return { text: o.text ?? SAVED, etag: '"e7"', hasLiterals: false };
    }),
    putConfigToml: vi.fn(),
    putConfig: vi.fn(),
    deleteRoute: vi.fn(),
    createRoute: vi.fn(),
  };
  const conn: ConnectionApi = {
    state: online,
    client: o.client === 'none' ? null : (client as unknown as AdminClient),
    kind: 'manual',
    retry: vi.fn(),
    connectManually: vi.fn(() => ({ ok: true as const })),
    subscribe: () => () => undefined,
  };
  const placed = vi.fn();
  function Probe(p: { toml: string }) {
    const h = useHandover({ onPlaced: placed });
    const [d, setD] = useConfigDraft();
    const loc = useLocation();
    return (
      <div>
        <output data-testid="path">{loc.pathname}</output>
        <output data-testid="phase">{h.phase.kind}</output>
        <output data-testid="code">{h.phase.kind === 'error' ? h.phase.code : ''}</output>
        <output data-testid="flags">
          {h.phase.kind === 'confirm' ? h.phase.plan.flags.map((f) => f.kind).join(',') : ''}
        </output>
        <output data-testid="replacing">
          {h.phase.kind === 'confirm' && h.phase.replacing ? h.phase.replacing.draft : ''}
        </output>
        <output data-testid="draft">{d.toml ?? ''}</output>
        <output data-testid="source">{d.source ? d.source.kind : ''}</output>
        <output data-testid="base">{d.base ? d.base.etag : ''}</output>
        <button onClick={() => h.start(p.toml)}>start</button>
        <button onClick={h.confirm}>confirm</button>
        <button onClick={h.cancel}>cancel</button>
        <button
          onClick={() =>
            setD((x) => ({
              ...x,
              base: { text: SAVED, etag: '"e1"', hasLiterals: false },
              toml: `${SAVED}# typed\n`,
            }))
          }
        >
          type
        </button>
        <button onClick={() => setD((x) => ({ ...x, status: 'saving' }))}>saving</button>
        <button onClick={() => setD((x) => ({ ...x, status: 'conflict' }))}>conflict</button>
      </div>
    );
  }
  const ui = (toml: string) =>
    render(
      <ConnectionContext.Provider value={conn}>
        <ConfigStoreProvider>
          <MemoryRouter initialEntries={['/routes']}>
            <Routes>
              <Route path="*" element={<Probe toml={toml} />} />
            </Routes>
          </MemoryRouter>
        </ConfigStoreProvider>
      </ConnectionContext.Provider>,
    );
  return { client, placed, ui };
}
const val = (id: string) => screen.getByTestId(id).textContent;
const click = (name: string) => userEvent.click(screen.getByRole('button', { name }));

describe('proposeDraft (the store step)', () => {
  const file = { text: SAVED, etag: '"e7"', hasLiterals: false };
  const plan = { text: `${SAVED}\n${POLICY}`, flags: [], dropsComments: false };

  it('sets the text, the file it was planned on and the source, and nothing else', () => {
    const d = proposeDraft(freshDraft(), file, plan);
    expect(d.toml).toBe(plan.text);
    expect(d.base).toEqual(file);
    expect(d.mode).toBe('toml');
    expect(d.source).toEqual({ kind: 'assistant', flags: [], dropsComments: false });
    expect(d.status).toBe('idle');
    expect(configDraftIsDirty(d)).toBe(true);
  });

  it('replaces JSON edits and earlier failure state, and starts in TOML', () => {
    const before = {
      ...freshDraft(),
      mode: 'json' as const,
      json: { text: '{}', seed: '', origin: '' },
      status: 'error' as const,
      refused: [{ path: 'x', message: 'no', severity: 'error' }] as never,
    };
    const d = proposeDraft(before, file, plan);
    expect(d.mode).toBe('toml');
    expect(d.json).toBeNull();
    expect(d.refused).toEqual([]);
    expect(d.status).toBe('idle');
  });

  it('does nothing while a save is in flight or a conflict is open', () => {
    const saving = { ...freshDraft(), status: 'saving' as const };
    expect(proposeDraft(saving, file, plan)).toBe(saving);
    const conflict = { ...freshDraft(), status: 'conflict' as const };
    expect(proposeDraft(conflict, file, plan)).toBe(conflict);
    const resolving = { ...freshDraft(), resolving: true };
    expect(proposeDraft(resolving, file, plan)).toBe(resolving);
  });

  it('a plan equal to the file leaves the draft clean', () => {
    const d = proposeDraft(freshDraft(), file, { ...plan, text: SAVED });
    expect(d.toml).toBeNull();
    expect(configDraftIsDirty(d)).toBe(false);
  });
});

describe('useHandover', () => {
  it('proposeDraft puts text in the draft and does not save', async () => {
    const { client, placed, ui } = setup();
    ui(POLICY);
    await click('start');
    await waitFor(() => expect(val('source')).toBe('assistant'));
    expect(val('draft')).toContain('breaker_failures = 3');
    expect(val('draft')).toContain('# mine');
    expect(val('phase')).toBe('idle');
    expect(val('base')).toBe('"e7"');
    // the editor's page, and the panel told (a narrow window closes it)
    expect(val('path')).toBe('/settings');
    expect(placed).toHaveBeenCalledTimes(1);
    // the only request made was the read
    expect(client.getConfigToml).toHaveBeenCalledTimes(1);
    for (const w of [
      client.putConfigToml,
      client.putConfig,
      client.createRoute,
      client.deleteRoute,
    ]) {
      expect(w).not.toHaveBeenCalled();
    }
  });

  it('asks before replacing unsaved edits, shows them, and keeps them on cancel', async () => {
    const { ui, placed } = setup();
    ui(POLICY);
    await click('type');
    expect(val('draft')).toContain('# typed');
    await click('start');
    await waitFor(() => expect(val('phase')).toBe('confirm'));
    expect(val('replacing')).toContain('# typed');
    // nothing moved yet
    expect(val('draft')).toContain('# typed');
    expect(val('source')).toBe('');
    expect(val('path')).toBe('/routes');
    await click('cancel');
    expect(val('phase')).toBe('idle');
    expect(val('draft')).toContain('# typed');
    expect(placed).not.toHaveBeenCalled();
  });

  it('replaces the edits only after an explicit confirm', async () => {
    const { ui, placed } = setup();
    ui(POLICY);
    await click('type');
    await click('start');
    await waitFor(() => expect(val('phase')).toBe('confirm'));
    await click('confirm');
    await waitFor(() => expect(val('source')).toBe('assistant'));
    expect(val('draft')).not.toContain('# typed');
    expect(val('draft')).toContain('breaker_failures = 3');
    expect(val('path')).toBe('/settings');
    expect(placed).toHaveBeenCalledTimes(1);
  });

  it('asks even on a clean draft when a key would go to another host', async () => {
    const { ui } = setup();
    ui(HOST_MOVE);
    await click('start');
    await waitFor(() => expect(val('phase')).toBe('confirm'));
    expect(val('flags')).toBe('host');
    expect(val('replacing')).toBe('');
    expect(val('draft')).toBe('');
    expect(val('path')).toBe('/routes');
    await click('confirm');
    await waitFor(() => expect(val('source')).toBe('assistant'));
  });

  it('confirm does nothing unless it is asking (a stray call cannot place a draft)', async () => {
    const { ui } = setup();
    ui(POLICY);
    await click('confirm');
    expect(val('phase')).toBe('idle');
    expect(val('source')).toBe('');
    expect(val('draft')).toBe('');
  });

  it('merges a fragment into the current config or rejects it', async () => {
    const a = setup({ text: '[[providers\nid =' });
    const v = a.ui(POLICY);
    await click('start');
    await waitFor(() => expect(val('phase')).toBe('error'));
    expect(val('code')).toBe('current_unreadable');
    expect(val('draft')).toBe('');
    v.unmount();

    const b = setup();
    b.ui('[[routes]]\nname = ""\ntargets = []\n');
    await click('start');
    await waitFor(() => expect(val('code')).toBe('cannot_merge'));
  });

  it('says so when the proposal changes nothing, and when it is not acceptable after all', async () => {
    const a = setup();
    const v = a.ui('[[routes]]\nname = "fast"\ntargets = [{ model = "groq/m" }]\n');
    await click('start');
    await waitFor(() => expect(val('code')).toBe('no_change'));
    v.unmount();
    const b = setup();
    b.ui('[server]\nlisten = "0.0.0.0:1"\n');
    await click('start');
    await waitFor(() => expect(val('code')).toBe('rejected'));
    expect(val('draft')).toBe('');
  });

  it('cannot read the saved config: an error, the draft untouched', async () => {
    const { ui } = setup({ readFails: true });
    ui(POLICY);
    await click('type');
    await click('start');
    await waitFor(() => expect(val('phase')).toBe('error'));
    expect(val('code')).toBe('read_failed');
    expect(val('draft')).toContain('# typed');
  });

  it('without a connection there is nothing to merge into', async () => {
    const { ui } = setup({ client: 'none' });
    ui(POLICY);
    await click('start');
    expect(val('phase')).toBe('error');
    expect(val('code')).toBe('offline');
  });

  it('never swaps the draft under a save or an open conflict', async () => {
    const a = setup();
    const v = a.ui(POLICY);
    await click('type');
    await click('saving');
    await click('start');
    await waitFor(() => expect(val('code')).toBe('busy'));
    expect(val('draft')).toContain('# typed');
    expect(a.client.getConfigToml).not.toHaveBeenCalled();
    v.unmount();

    const b = setup();
    b.ui(POLICY);
    await click('conflict');
    await click('start');
    await waitFor(() => expect(val('code')).toBe('busy'));
  });

  it('a save that starts while the file is being read wins: the draft is not replaced', async () => {
    const { ui, client } = setup();
    let release: (v: { text: string; etag: string; hasLiterals: boolean }) => void = () =>
      undefined;
    client.getConfigToml.mockImplementationOnce(() => new Promise((r) => (release = r)));
    ui(POLICY);
    await click('start');
    await click('saving');
    await act(async () => release({ text: SAVED, etag: '"e7"', hasLiterals: false }));
    await waitFor(() => expect(val('code')).toBe('busy'));
    expect(val('source')).toBe('');
  });

  it('a save that starts while the file is read ends in the busy error, never in the question', async () => {
    const { ui, client } = setup();
    let release: (v: { text: string; etag: string; hasLiterals: boolean }) => void = () =>
      undefined;
    client.getConfigToml.mockImplementationOnce(() => new Promise((r) => (release = r)));
    ui(HOST_MOVE);
    await click('start');
    await click('saving');
    await act(async () => release({ text: SAVED, etag: '"e7"', hasLiterals: false }));
    await waitFor(() => expect(val('phase')).toBe('error'));
    expect(val('code')).toBe('busy');
  });

  it('cancel while the file is being read: what arrives later is dropped', async () => {
    const { ui, client, placed } = setup();
    let release: (v: { text: string; etag: string; hasLiterals: boolean }) => void = () =>
      undefined;
    client.getConfigToml.mockImplementationOnce(() => new Promise((r) => (release = r)));
    ui(POLICY);
    await click('start');
    await click('cancel');
    await act(async () => release({ text: SAVED, etag: '"e7"', hasLiterals: false }));
    expect(val('phase')).toBe('idle');
    expect(val('source')).toBe('');
    expect(val('path')).toBe('/routes');
    expect(placed).not.toHaveBeenCalled();
  });

  it('a second start while one is in progress is ignored', async () => {
    const { ui, client } = setup();
    let release: (v: { text: string; etag: string; hasLiterals: boolean }) => void = () =>
      undefined;
    client.getConfigToml.mockImplementationOnce(() => new Promise((r) => (release = r)));
    ui(POLICY);
    await click('start');
    await click('start');
    expect(client.getConfigToml).toHaveBeenCalledTimes(1);
    await act(async () => release({ text: SAVED, etag: '"e7"', hasLiterals: false }));
    await waitFor(() => expect(val('source')).toBe('assistant'));
  });
});

describe('useHandover: a read belongs to the connection it started on', () => {
  it('a file read that was started on an earlier connection is dropped when it arrives', async () => {
    let release: (v: { text: string; etag: string; hasLiterals: boolean }) => void = () =>
      undefined;
    const oldClient = {
      getConfigToml: vi.fn(
        () =>
          new Promise<{ text: string; etag: string; hasLiterals: boolean }>((r) => (release = r)),
      ),
    };
    const newClient = {
      getConfigToml: vi.fn(async () => ({ text: SAVED, etag: '"n1"', hasLiterals: false })),
    };
    const conn = (c: unknown): ConnectionApi => ({
      state: online,
      client: c as unknown as AdminClient,
      kind: 'manual',
      retry: vi.fn(),
      connectManually: vi.fn(() => ({ ok: true as const })),
      subscribe: () => () => undefined,
    });
    const placed = vi.fn();
    function Probe() {
      const h = useHandover({ onPlaced: placed });
      const [d] = useConfigDraft();
      const loc = useLocation();
      return (
        <div>
          <output data-testid="path">{loc.pathname}</output>
          <output data-testid="phase">{h.phase.kind}</output>
          <output data-testid="draft">{d.toml ?? ''}</output>
          <button onClick={() => h.start(POLICY)}>start</button>
        </div>
      );
    }
    const tree = (c: unknown) => (
      <ConnectionContext.Provider value={conn(c)}>
        <ConfigStoreProvider>
          <MemoryRouter initialEntries={['/routes']}>
            <Routes>
              <Route path="*" element={<Probe />} />
            </Routes>
          </MemoryRouter>
        </ConfigStoreProvider>
      </ConnectionContext.Provider>
    );
    const view = render(tree(oldClient));
    await userEvent.click(screen.getByRole('button', { name: 'start' }));
    expect(val('phase')).toBe('reading');
    // the token rotated (or another relay was chosen): a new client, same screen
    view.rerender(tree(newClient));
    await waitFor(() => expect(val('phase')).toBe('idle'));
    await act(async () => {
      release({ text: SAVED, etag: '"old"', hasLiterals: false });
      await Promise.resolve();
    });
    expect(val('phase')).toBe('idle');
    expect(val('draft')).toBe('');
    expect(val('path')).toBe('/routes');
    expect(placed).not.toHaveBeenCalled();
    // and a new start uses the new connection
    await userEvent.click(screen.getByRole('button', { name: 'start' }));
    await waitFor(() => expect(val('path')).toBe('/settings'));
    expect(newClient.getConfigToml).toHaveBeenCalledTimes(1);
  });
});
