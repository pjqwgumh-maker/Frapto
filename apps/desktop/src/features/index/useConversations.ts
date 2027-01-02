// SPDX-License-Identifier: Apache-2.0
//
// The list of conversations and the five things that change it, over a ConversationStore. Nothing here
// knows about the screen. What a failure says is a code (`error`), never the store's or the disk's own text:
// a StoreError carries its code, anything else thrown reads as "unexpected" (code undefined).
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  StoreError,
  type Conversation,
  type ConversationStore,
  type StoreErrorCode,
} from '../../store/types';

export const DEFAULT_ROUTE = 'frapto/auto';

export type ListStatus =
  /** The first read has not come back. */
  | 'loading'
  | 'ready'
  /** Nothing has ever been read: the list is empty because we could not look, not because it is empty. */
  | 'failed';

export interface LastError {
  /** `undefined` is an error that was not a StoreError: the generic sentence. */
  code: StoreErrorCode | undefined;
}

export interface ConversationsApi {
  status: ListStatus;
  items: Conversation[];
  error: LastError | null;
  /** A change is in flight: a second one is refused until it is done. */
  busy: boolean;
  clearError(): void;
  reload(): Promise<void>;
  create(): Promise<Conversation | undefined>;
  /** `true` when it was saved. */
  rename(id: string, title: string): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  removeAll(): Promise<boolean>;
  /** Reports a failure that happened outside a store call, in the same fixed way. */
  fail(e: unknown): void;
}

const codeOf = (e: unknown): LastError => ({ code: e instanceof StoreError ? e.code : undefined });

export function useConversations(o: {
  store: ConversationStore;
  now: () => number;
  newId: () => string;
  route?: string;
  /** Changing it reads the list again (the screen calls this after it wrote to the store itself). */
  refreshToken?: number;
}): ConversationsApi {
  const { store, now, newId, refreshToken } = o;
  const route = o.route ?? DEFAULT_ROUTE;
  const [status, setStatus] = useState<ListStatus>('loading');
  const [items, setItems] = useState<Conversation[]>([]);
  const [error, setError] = useState<LastError | null>(null);
  const [busy, setBusy] = useState(false);

  const alive = useRef(true);
  const lock = useRef(false); // synchronous: two clicks in one task must not both pass
  const latest = useRef(0); // only the newest read may set the list
  const loaded = useRef(false);
  const nowRef = useRef(now);
  nowRef.current = now;
  const newIdRef = useRef(newId);
  newIdRef.current = newId;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(async (): Promise<boolean> => {
    const mine = ++latest.current;
    try {
      const list = await store.list();
      if (!Array.isArray(list)) throw new Error('not a list');
      if (!alive.current || mine !== latest.current) return true;
      loaded.current = true;
      setItems(list);
      setStatus('ready');
      return true;
    } catch (e) {
      if (!alive.current || mine !== latest.current) return false;
      setError(codeOf(e));
      if (!loaded.current) setStatus('failed');
      return false;
    }
  }, [store]);

  // First read, and again whenever the store or the token changes.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else setError(null);
    void read();
  }, [read, refreshToken]);

  /** Runs one change: one at a time, a fixed error on failure, the list read again on success. */
  const change = useCallback(
    async <T>(work: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
      if (lock.current) return { ok: false };
      lock.current = true;
      setBusy(true);
      try {
        const value = await work();
        if (alive.current) setError(null);
        await read();
        return { ok: true, value };
      } catch (e) {
        if (alive.current) setError(codeOf(e));
        return { ok: false };
      } finally {
        lock.current = false;
        if (alive.current) setBusy(false);
      }
    },
    [read],
  );

  return {
    status,
    items,
    error,
    busy,
    clearError: useCallback(() => setError(null), []),
    reload: useCallback(async () => {
      setError(null);
      await read();
    }, [read]),
    create: useCallback(async () => {
      const r = await change(() =>
        store.create({ id: newIdRef.current(), title: '', route }, nowRef.current()),
      );
      return r.ok ? r.value : undefined;
    }, [change, store, route]),
    rename: useCallback(
      async (id, title) => (await change(() => store.rename(id, title, nowRef.current()))).ok,
      [change, store],
    ),
    remove: useCallback(async (id) => (await change(() => store.remove(id))).ok, [change, store]),
    removeAll: useCallback(async () => (await change(() => store.removeAll())).ok, [change, store]),
    fail: useCallback((e: unknown) => setError(codeOf(e)), []),
  };
}
