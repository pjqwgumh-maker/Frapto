// SPDX-License-Identifier: Apache-2.0
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import type { SessionListApi } from './useSessionList';
import { useFolderTrust } from './useFolderTrust';
import { WorkspacePanel } from './WorkspacePanel';

const EN = en as Record<string, string>;
beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('en');
  });
});
const index: SessionListApi = {
  list: 'ready',
  sessions: [],
  resumingId: null,
  starting: false,
  note: undefined,
  currentId: undefined,
  reload: async () => undefined,
  resume: async () => 'opened',
  startNew: async () => 'opened',
};
const folder = { path: '/home/aiko/blog', label: 'blog' };

describe('WorkspacePanel: the trust note is on the screen, read only', () => {
  it('shows the two settings files with their words, and says this screen only shows it', () => {
    render(
      <WorkspacePanel
        folder={folder}
        trust={{ kind: 'ready', view: { permissions: 'untrusted', instructions: 'none' } }}
        index={index}
      />,
    );
    expect(screen.getByText(EN['coding.trust.title']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.trust.readonly']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.trust.state.untrusted']!)).toBeInTheDocument();
    // the only keys of the whole column are the list's (a new one, and none for trust)
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      EN['coding.index.new'],
    ]);
  });

  it('loading and failed are fixed sentences; a failure is never shown as "being read"', () => {
    const { rerender } = render(
      <WorkspacePanel folder={folder} trust={{ kind: 'loading' }} index={index} />,
    );
    expect(screen.getByText(EN['coding.panel.trust_loading']!)).toBeInTheDocument();
    rerender(<WorkspacePanel folder={folder} trust={{ kind: 'failed' }} index={index} />);
    expect(screen.getByText(EN['coding.panel.trust_failed']!)).toBeInTheDocument();
    expect(screen.queryByText(EN['coding.trust.state.trusted']!)).toBeNull();
  });
});

describe('useFolderTrust', () => {
  it('asks once for the folder and reads the two words; it never asks for a grant', async () => {
    const get = vi.fn(async () => ({
      permissions: { state: 'trusted', summary: 'IGNORE ME' },
      instructions: { state: 'untrusted' },
    }));
    const { result } = renderHook(() => useFolderTrust(get, '/a'));
    await waitFor(() => expect(result.current.kind).toBe('ready'));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ cwd: '/a' });
    expect(result.current).toEqual({
      kind: 'ready',
      view: { permissions: 'trusted', instructions: 'untrusted' },
    });
  });
  it('a failure is `failed`; an answer for a folder that was left is dropped', async () => {
    const reject = async () => Promise.reject(new Error('x'));
    const bad = renderHook(() => useFolderTrust(reject, '/a'));
    await waitFor(() => expect(bad.result.current.kind).toBe('failed'));
    let releaseA!: (v: unknown) => void;
    const lateA = new Promise((r) => (releaseA = r));
    const get = vi.fn(({ cwd }: { cwd: string }) => (cwd === '/a' ? lateA : new Promise(() => {})));
    const h = renderHook(({ cwd }) => useFolderTrust(get, cwd), { initialProps: { cwd: '/a' } });
    h.rerender({ cwd: '/b' });
    releaseA({ permissions: { state: 'trusted' }, instructions: { state: 'trusted' } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // the answer for the folder that was left is not shown; the new folder is still being asked
    expect(get).toHaveBeenCalledTimes(2);
    expect(h.result.current.kind).toBe('loading');
  });
  it('no function or no folder asks nothing', async () => {
    const get = vi.fn();
    renderHook(() => useFolderTrust(null, '/a'));
    renderHook(() => useFolderTrust(get, undefined));
    expect(get).not.toHaveBeenCalled();
  });
});
