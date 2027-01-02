// SPDX-License-Identifier: Apache-2.0
//
// Shared by the session and screen tests: a clock that moves only when asked, ids that count, and a store
// wrapper that can fail one call on purpose.

import { MemoryStore } from '../../store/memoryStore';
import type { ConversationStore } from '../../store/types';
import { StoreError } from '../../store/types';

export const T0 = Date.UTC(2027, 0, 2, 12, 0, 0);

/** A clock that advances one second per reading: times are distinct and ordered, and nothing is real time. */
export function clock(start = T0): () => number {
  let t = start;
  return () => (t += 1000);
}

/** uuid-shaped ids (the store accepts `[0-9a-f-]{36}`), counting from `from`. */
export function ids(from = 1): () => string {
  let n = from;
  return () => `00000000-0000-4000-8000-${(0x100000 + n++).toString(16).padStart(12, '0')}`;
}

/** The id `ids()` gives for its n-th call. */
export const idOf = (n: number): string =>
  `00000000-0000-4000-8000-${(0x100000 + n).toString(16).padStart(12, '0')}`;

type Method = keyof ConversationStore;

/** A MemoryStore whose named methods can be made to fail (with a StoreError code) or to wait. */
export class FlakyStore implements ConversationStore {
  readonly inner = new MemoryStore();
  readonly calls: Method[] = [];
  readonly failing = new Map<
    Method,
    'invalid' | 'too_large' | 'limit' | 'not_found' | 'store_full' | 'io'
  >();

  #go<T>(m: Method, f: () => Promise<T>): Promise<T> {
    this.calls.push(m);
    const code = this.failing.get(m);
    if (code) return Promise.reject(new StoreError(code));
    return f();
  }
  list: ConversationStore['list'] = () => this.#go('list', () => this.inner.list());
  create: ConversationStore['create'] = (c, now) =>
    this.#go('create', () => this.inner.create(c, now));
  rename: ConversationStore['rename'] = (id, title, now) =>
    this.#go('rename', () => this.inner.rename(id, title, now));
  setRoute: ConversationStore['setRoute'] = (id, r, now) =>
    this.#go('setRoute', () => this.inner.setRoute(id, r, now));
  remove: ConversationStore['remove'] = (id) => this.#go('remove', () => this.inner.remove(id));
  removeAll: ConversationStore['removeAll'] = () =>
    this.#go('removeAll', () => this.inner.removeAll());
  entries: ConversationStore['entries'] = (id) => this.#go('entries', () => this.inner.entries(id));
  append: ConversationStore['append'] = (e, now) =>
    this.#go('append', () => this.inner.append(e, now));
  finish: ConversationStore['finish'] = (id, p, now) =>
    this.#go('finish', () => this.inner.finish(id, p, now));
  recoverPending: ConversationStore['recoverPending'] = (now) =>
    this.#go('recoverPending', () => this.inner.recoverPending(now));
}
