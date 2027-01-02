// SPDX-License-Identifier: Apache-2.0
//
// A ConversationStore that lives in a Map and nowhere else: no localStorage, no IndexedDB, nothing on disk.
// It backs the unit tests and the browser-only web mode (D15). It follows the same rules as the Rust
// crate `desktop-store`, and both run the same contract vectors. Whatever goes in or comes out is copied,
// so a caller that keeps a reference cannot change what is stored.

import { ownValue } from '../chat/safeRead';
import { utf8Length } from '../chat/turn';
import {
  checkTextSize,
  cleanStamp,
  normalizeTitle,
  readId,
  readNow,
  readRole,
  readRoute,
  readStatus,
  readText,
} from './validate';
import {
  LIMITS,
  SOFT_LIMIT_BYTES,
  StoreError,
  type Conversation,
  type ConversationStore,
  type Entry,
  type EntryStatus,
  type Stamp,
} from './types';

interface Slot {
  conversation: Conversation;
  entries: Entry[];
}

const copyEntry = (e: Entry): Entry => ({ ...e, ...(e.stamp ? { stamp: { ...e.stamp } } : {}) });

export interface MemoryStoreOptions {
  /**
   * Only for tests: the limit at which writes fail with `store_full`. Default: 256 MiB (D11). It counts the
   * UTF-8 bytes of entry text only; the SQLite store counts the pages its file holds (so the two differ for
   * small limits; see contract.test.ts and desktop-store/src/tests.rs).
   */
  softLimitBytes?: number;
}

export class MemoryStore implements ConversationStore {
  readonly #slots = new Map<string, Slot>();
  /** Entry id -> the stored entry (ids are unique across conversations). */
  readonly #byId = new Map<string, Entry>();
  /** Bytes of entry text held (UTF-8). */
  #bytes = 0;
  readonly #softLimit: number;

  constructor(options: MemoryStoreOptions = {}) {
    this.#softLimit = options.softLimitBytes ?? SOFT_LIMIT_BYTES;
  }

  #slot(id: string): Slot {
    const slot = this.#slots.get(id);
    if (slot === undefined) throw new StoreError('not_found');
    return slot;
  }

  #drop(slot: Slot): void {
    for (const e of slot.entries) {
      this.#byId.delete(e.id);
      this.#bytes -= utf8Length(e.text);
    }
  }

  async list(): Promise<Conversation[]> {
    return [...this.#slots.values()]
      .map((s) => ({ ...s.conversation }))
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt ||
          b.createdAt - a.createdAt ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
  }

  async create(
    c: { id: string; title: string; route: string },
    now: number,
  ): Promise<Conversation> {
    const id = readId(ownValue(c, 'id'));
    const title = normalizeTitle(ownValue(c, 'title'));
    const route = readRoute(ownValue(c, 'route'));
    const at = readNow(now);
    if (this.#slots.has(id)) throw new StoreError('invalid');
    if (this.#slots.size >= LIMITS.conversations) throw new StoreError('limit');
    const conversation: Conversation = { id, title, route, createdAt: at, updatedAt: at };
    this.#slots.set(id, { conversation, entries: [] });
    return { ...conversation };
  }

  async rename(id: string, title: string, now: number): Promise<void> {
    const key = readId(id);
    const clean = normalizeTitle(title);
    const at = readNow(now);
    const slot = this.#slot(key);
    slot.conversation.title = clean;
    slot.conversation.updatedAt = at;
  }

  async setRoute(id: string, route: string, now: number): Promise<void> {
    const key = readId(id);
    const clean = readRoute(route);
    const at = readNow(now);
    const slot = this.#slot(key);
    slot.conversation.route = clean;
    slot.conversation.updatedAt = at;
  }

  async remove(id: string): Promise<void> {
    const slot = this.#slot(readId(id));
    this.#drop(slot);
    this.#slots.delete(slot.conversation.id);
  }

  async removeAll(): Promise<void> {
    this.#slots.clear();
    this.#byId.clear();
    this.#bytes = 0;
  }

  async entries(conversationId: string): Promise<Entry[]> {
    return this.#slot(readId(conversationId)).entries.map(copyEntry);
  }

  async append(e: Omit<Entry, 'seq'>, now: number): Promise<Entry> {
    const id = readId(ownValue(e, 'id'));
    const conversationId = readId(ownValue(e, 'conversationId'));
    const role = readRole(ownValue(e, 'role'));
    const status = readStatus(ownValue(e, 'status'));
    const createdAt = readNow(ownValue(e, 'createdAt'));
    const stamp = cleanStamp(ownValue(e, 'stamp'));
    const at = readNow(now);
    const text = readText(ownValue(e, 'text'));
    checkTextSize(role, text);
    const slot = this.#slot(conversationId);
    if (this.#byId.has(id)) throw new StoreError('invalid');
    if (slot.entries.length >= LIMITS.entriesPerConversation) throw new StoreError('limit');
    const size = utf8Length(text);
    if (this.#bytes + size > this.#softLimit) throw new StoreError('store_full');
    const entry: Entry = {
      id,
      conversationId,
      seq: slot.entries.length + 1,
      role,
      text,
      status,
      ...(stamp ? { stamp } : {}),
      createdAt,
    };
    slot.entries.push(entry);
    this.#byId.set(id, entry);
    this.#bytes += size;
    slot.conversation.updatedAt = at;
    return copyEntry(entry);
  }

  async finish(
    id: string,
    patch: { text: string; status: EntryStatus; stamp?: Stamp },
    now: number,
  ): Promise<void> {
    const key = readId(id);
    const text = readText(ownValue(patch, 'text'));
    const status = readStatus(ownValue(patch, 'status'));
    if (status === 'pending') throw new StoreError('invalid');
    const stamp = cleanStamp(ownValue(patch, 'stamp'));
    const at = readNow(now);
    const entry = this.#byId.get(key);
    if (entry === undefined) throw new StoreError('not_found');
    if (entry.status !== 'pending') throw new StoreError('invalid');
    checkTextSize(entry.role, text);
    const grow = utf8Length(text) - utf8Length(entry.text);
    if (grow > 0 && this.#bytes + grow > this.#softLimit) throw new StoreError('store_full');
    entry.text = text;
    entry.status = status;
    if (stamp) entry.stamp = stamp;
    this.#bytes += grow;
    this.#slot(entry.conversationId).conversation.updatedAt = at;
  }

  async recoverPending(now: number): Promise<number> {
    const at = readNow(now);
    let count = 0;
    for (const slot of this.#slots.values()) {
      let touched = false;
      for (const e of slot.entries) {
        if (e.status === 'pending') {
          e.status = 'unknown';
          count++;
          touched = true;
        }
      }
      if (touched) slot.conversation.updatedAt = at;
    }
    return count;
  }
}
