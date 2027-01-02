// SPDX-License-Identifier: Apache-2.0
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../../store/memoryStore';
import { openStore, useStoreStartup, type StoreEnv } from './startup';
import { FlakyStore, T0, idOf } from './testkit';

const env = (store: MemoryStore | FlakyStore, available = true): StoreEnv => ({
  store,
  status: () => Promise.resolve({ available, recovered: 0 }),
});

async function withPending(store: MemoryStore) {
  await store.create({ id: idOf(1), title: 'old', route: 'frapto/auto' }, T0);
  await store.append(
    {
      id: idOf(2),
      conversationId: idOf(1),
      role: 'user',
      text: 'q',
      status: 'complete',
      createdAt: T0,
    },
    T0,
  );
  await store.append(
    {
      id: idOf(3),
      conversationId: idOf(1),
      role: 'answer',
      text: '',
      status: 'pending',
      createdAt: T0,
    },
    T0,
  );
}

describe('openStore: what happens before the first list is read', () => {
  it('on startup pending entries are recovered to unknown before the list renders', async () => {
    const store = new MemoryStore();
    await withPending(store);
    const { result } = renderHook(() => useStoreStartup(env(store), () => T0 + 5));
    // Not ready yet: the list must not render on top of a pending entry.
    expect(result.current.state).toBe('opening');
    await waitFor(() => expect(result.current.state).toBe('ready'));
    const entries = await store.entries(idOf(1));
    expect(entries.map((e) => e.status)).toEqual(['complete', 'unknown']);
  });

  it('recovery runs once per store, so a later mount cannot mark the entry of a running turn', async () => {
    const store = new MemoryStore();
    const recover = vi.spyOn(store, 'recoverPending');
    const e = env(store);
    await openStore(e, () => T0);
    await openStore(e, () => T0);
    await openStore({ ...e }, () => T0);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('a store the shell could not open is unavailable, and nothing is read from it', async () => {
    const store = new MemoryStore();
    const recover = vi.spyOn(store, 'recoverPending');
    await expect(openStore(env(store, false), () => T0)).resolves.toBe('unavailable');
    expect(recover).not.toHaveBeenCalled();
  });

  it('a recovery that fails is unavailable, and asking again tries again', async () => {
    const store = new FlakyStore();
    store.failing.set('recoverPending', 'io');
    const { result } = renderHook(() => useStoreStartup(env(store), () => T0));
    await waitFor(() => expect(result.current.state).toBe('unavailable'));
    store.failing.delete('recoverPending');
    act(() => result.current.recheck());
    await waitFor(() => expect(result.current.state).toBe('ready'));
  });

  it('a status that throws is unavailable (fixed state, no message kept)', async () => {
    const store = new MemoryStore();
    const bad: StoreEnv = { store, status: () => Promise.reject(new Error('/home/x/secret.db')) };
    await expect(openStore(bad, () => T0)).resolves.toBe('unavailable');
  });
});
