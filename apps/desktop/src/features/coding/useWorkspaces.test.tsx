// SPDX-License-Identifier: Apache-2.0
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fakeWorkspaceApi, folder } from './testkit.workspaceApi';
import { useWorkspaces } from './useWorkspaces';

describe('useWorkspaces (the rules under the screen)', () => {
  it('two presses that reach the hook at once open one window (the lock, not the key, guards it)', async () => {
    let release!: () => void;
    const pickGate = new Promise<void>((r) => (release = r));
    const api = fakeWorkspaceApi({ pickGate, picks: [null] });
    const { result } = renderHook(() => useWorkspaces(api, () => undefined));
    await waitFor(() => expect(result.current.state.kind).toBe('empty'));
    await act(async () => {
      void result.current.pick();
      void result.current.pick();
      release();
    });
    expect(api.calls.filter((c) => c === 'pick')).toHaveLength(1);
  });

  it('a Node.js answer that arrives after the screen went away starts nothing', async () => {
    let release!: () => void;
    const nodeGate = new Promise<void>((r) => (release = r));
    const api = fakeWorkspaceApi({ nodeGate, saved: [folder('/a')] });
    const { unmount } = renderHook(() => useWorkspaces(api, () => undefined));
    unmount();
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.calls).toEqual(['nodeCheck']);
  });

  it('never keeps more than 20 folders even if the wire layer hands over more', async () => {
    const api = fakeWorkspaceApi({
      saved: Array.from({ length: 25 }, (_, i) => folder(`/w/p${i}`)),
    });
    const { result } = renderHook(() => useWorkspaces(api, () => undefined));
    await waitFor(() => expect(result.current.state.kind).toBe('empty'));
    expect(result.current.recent).toHaveLength(20);
  });
});
