// SPDX-License-Identifier: Apache-2.0
//
// The ConversationStore of the desktop app: every call is one Tauri command (`store_*`, Rust side:
// src-tauri/src/commands/store.rs over the `desktop-store` crate). The page never sends SQL, a path or a
// file name; it sends the same values as the MemoryStore takes, and the shell checks them again (D11: the
// Rust side does not trust the WebView).
//
// Wire format. `invoke(command, args)`; `args` is `{}` when the command takes none, otherwise `{ args: {...} }`:
//   list            store_list             {}
//   create          store_create           { args: { id, title, route, now } }
//   rename          store_rename           { args: { id, title, now } }
//   setRoute        store_set_route        { args: { id, route, now } }
//   remove          store_remove           { args: { id } }
//   removeAll       store_remove_all       {}
//   entries         store_entries          { args: { conversationId } }
//   append          store_append           { args: { entry: { id, conversationId, role, text, status, stamp?, createdAt }, now } }
//   finish          store_finish           { args: { id, patch: { text, status, stamp? }, now } }
//   recoverPending  store_recover_pending  { args: { now } }
//   (status)        store_status           {}   -> { available, recovered }  (see readStoreStatus)
// A failure is a rejection with one of the six codes of StoreError as a plain string; anything else that
// comes back (a Tauri error about a missing key, an Error, an object) becomes `io`, and none of its text is
// kept. Nothing in a reply is trusted either: it is rebuilt field by field, and a reply of the wrong shape is
// `io`.
//
// Before a string is sent it is made well formed (an unpaired surrogate becomes U+FFFD, as UTF-8 would):
// JSON with a lone surrogate escape cannot be parsed by the Rust side, and the whole call would fail.
// Values that are not strings are sent as they are; the shell refuses them with `invalid`.

import { ownValue } from '../chat/safeRead';
import {
  cleanStamp,
  readId,
  readNow,
  readRole,
  readRoute,
  readStatus,
  toWellFormed,
} from './validate';
import {
  StoreError,
  type Conversation,
  type ConversationStore,
  type Entry,
  type EntryStatus,
  type StoreErrorCode,
} from './types';

/** `invoke` of `@tauri-apps/api/core`, or a stand-in. */
export type Invoke = (cmd: string, args: unknown) => Promise<unknown>;

const CODES: readonly string[] = [
  'invalid',
  'too_large',
  'limit',
  'not_found',
  'store_full',
  'io',
] satisfies StoreErrorCode[];

const CMD = {
  list: 'store_list',
  create: 'store_create',
  rename: 'store_rename',
  setRoute: 'store_set_route',
  remove: 'store_remove',
  removeAll: 'store_remove_all',
  entries: 'store_entries',
  append: 'store_append',
  finish: 'store_finish',
  recoverPending: 'store_recover_pending',
  status: 'store_status',
} as const;

/** A rejection is a StoreError only when it is exactly one of the six codes; anything else is `io`. */
function toStoreError(e: unknown): StoreError {
  return new StoreError(typeof e === 'string' && CODES.includes(e) ? (e as StoreErrorCode) : 'io');
}

/** A reply that does not have the shape the wire format promises is `io`, whatever was wrong with it. */
function shaped<T>(build: () => T): T {
  try {
    return build();
  } catch {
    throw new StoreError('io');
  }
}

const bad = (): never => {
  throw new StoreError('io');
};

function parseConversation(v: unknown): Conversation {
  return shaped(() => {
    const title = ownValue(v, 'title');
    if (typeof title !== 'string') return bad();
    return {
      id: readId(ownValue(v, 'id')),
      title,
      route: readRoute(ownValue(v, 'route')),
      createdAt: readNow(ownValue(v, 'createdAt')),
      updatedAt: readNow(ownValue(v, 'updatedAt')),
    };
  });
}

function parseEntry(v: unknown): Entry {
  return shaped(() => {
    const text = ownValue(v, 'text');
    const seq = ownValue(v, 'seq');
    if (
      typeof text !== 'string' ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 1
    ) {
      return bad();
    }
    const stamp = cleanStamp(ownValue(v, 'stamp'));
    return {
      id: readId(ownValue(v, 'id')),
      conversationId: readId(ownValue(v, 'conversationId')),
      seq,
      role: readRole(ownValue(v, 'role')),
      text,
      status: readStatus(ownValue(v, 'status')) as EntryStatus,
      ...(stamp === undefined ? {} : { stamp }),
      createdAt: readNow(ownValue(v, 'createdAt')),
    };
  });
}

function parseList<T>(v: unknown, one: (x: unknown) => T): T[] {
  if (!Array.isArray(v)) return bad();
  return v.map(one);
}

/** A string made well formed; anything else unchanged. */
const wf = (v: unknown): unknown => (typeof v === 'string' ? toWellFormed(v) : v);

/**
 * A stamp for the wire: an object's own data properties with their strings made well formed (an unknown key
 * is kept, so that the shell refuses it); anything else unchanged. A key with an undefined value is refused.
 */
function stampForWire(v: unknown): unknown {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return wf(v);
  let keys: string[];
  try {
    keys = Object.keys(v);
  } catch {
    return undefined;
  }
  const out = Object.fromEntries(keys.map((k) => [k, wf(ownValue(v, k))]));
  // JSON drops a key whose value is undefined, so the shell would see a shorter (maybe empty) stamp and
  // accept it where MemoryStore refuses `{ route: undefined }`. Refused here, the same way (review M2).
  if (Object.values(out).some((x) => x === undefined)) throw new StoreError('invalid');
  return out;
}

/** `{ key: value, ... }` with the keys whose value is not undefined (the wire is JSON: undefined is absent). */
function fields(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

class TauriStore implements ConversationStore {
  readonly #invoke: Invoke;

  constructor(invoke: Invoke) {
    this.#invoke = invoke;
  }

  async #send(cmd: string, args: unknown): Promise<unknown> {
    try {
      return await this.#invoke(cmd, args);
    } catch (e) {
      throw toStoreError(e);
    }
  }

  async list(): Promise<Conversation[]> {
    return parseList(await this.#send(CMD.list, {}), parseConversation);
  }

  async create(
    c: { id: string; title: string; route: string },
    now: number,
  ): Promise<Conversation> {
    const reply = await this.#send(CMD.create, {
      args: fields({
        id: wf(ownValue(c, 'id')),
        title: wf(ownValue(c, 'title')),
        route: wf(ownValue(c, 'route')),
        now,
      }),
    });
    return parseConversation(reply);
  }

  async rename(id: string, title: string, now: number): Promise<void> {
    await this.#send(CMD.rename, { args: fields({ id: wf(id), title: wf(title), now }) });
  }

  async setRoute(id: string, route: string, now: number): Promise<void> {
    await this.#send(CMD.setRoute, { args: fields({ id: wf(id), route: wf(route), now }) });
  }

  async remove(id: string): Promise<void> {
    await this.#send(CMD.remove, { args: fields({ id: wf(id) }) });
  }

  async removeAll(): Promise<void> {
    await this.#send(CMD.removeAll, {});
  }

  async entries(conversationId: string): Promise<Entry[]> {
    const reply = await this.#send(CMD.entries, {
      args: fields({ conversationId: wf(conversationId) }),
    });
    return parseList(reply, parseEntry);
  }

  async append(e: Omit<Entry, 'seq'>, now: number): Promise<Entry> {
    const reply = await this.#send(CMD.append, {
      args: fields({
        entry: fields({
          id: wf(ownValue(e, 'id')),
          conversationId: wf(ownValue(e, 'conversationId')),
          role: wf(ownValue(e, 'role')),
          text: wf(ownValue(e, 'text')),
          status: wf(ownValue(e, 'status')),
          stamp: stampForWire(ownValue(e, 'stamp')),
          createdAt: ownValue(e, 'createdAt'),
        }),
        now,
      }),
    });
    return parseEntry(reply);
  }

  async finish(
    id: string,
    patch: { text: string; status: EntryStatus; stamp?: Entry['stamp'] },
    now: number,
  ): Promise<void> {
    await this.#send(CMD.finish, {
      args: fields({
        id: wf(id),
        patch: fields({
          text: wf(ownValue(patch, 'text')),
          status: wf(ownValue(patch, 'status')),
          stamp: stampForWire(ownValue(patch, 'stamp')),
        }),
        now,
      }),
    });
  }

  async recoverPending(now: number): Promise<number> {
    const reply = await this.#send(CMD.recoverPending, { args: fields({ now }) });
    return shaped(() => readNow(reply));
  }
}

export function createTauriStore(invoke: Invoke): ConversationStore {
  return new TauriStore(invoke);
}

export interface StoreStatus {
  /** False when the database could not be opened: the page shows the gate (`store_unavailable`). */
  available: boolean;
  /** How many `pending` entries of a previous run the shell turned into `unknown` at start-up. */
  recovered: number;
}

/**
 * Whether the shell could open the database, and how many pending entries it recovered. Never throws: any
 * failure or odd reply is "unavailable" (the page then cannot save anything, and says so).
 */
export async function readStoreStatus(invoke: Invoke): Promise<StoreStatus> {
  try {
    const reply = await invoke(CMD.status, {});
    const available = ownValue(reply, 'available');
    const recovered = ownValue(reply, 'recovered');
    if (
      typeof available === 'boolean' &&
      typeof recovered === 'number' &&
      Number.isSafeInteger(recovered) &&
      recovered >= 0
    ) {
      return { available, recovered };
    }
  } catch {
    // fall through
  }
  return { available: false, recovered: 0 };
}
