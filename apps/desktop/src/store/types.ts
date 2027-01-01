// SPDX-License-Identifier: Apache-2.0
//
// What a conversation store looks like from the screen's side (D2, D10, D11). Two implementations sit behind
// it: MemoryStore (unit tests and the browser-only web mode) and TauriStore (Task 8, the Rust crate
// `desktop-store` behind a narrow set of commands). Both run the same contract vectors. Nothing here
// mentions the token, and a StoreError never carries text the user or the model wrote.

import type { Stamp } from '../chat/stamp';

export type { Stamp };

export type EntryStatus = 'pending' | 'complete' | 'partial' | 'stopped' | 'unknown' | 'failed';

export interface Conversation {
  id: string;
  title: string;
  route: string;
  createdAt: number;
  updatedAt: number;
}

export interface Entry {
  id: string;
  conversationId: string;
  /** 1, 2, 3... inside one conversation, assigned by the store. */
  seq: number;
  role: 'user' | 'answer';
  text: string;
  status: EntryStatus;
  stamp?: Stamp;
  createdAt: number;
}

export interface ConversationStore {
  /** Newest `updatedAt` first (ties: newer `createdAt`, then larger id). */
  list(): Promise<Conversation[]>;
  create(c: { id: string; title: string; route: string }, now: number): Promise<Conversation>;
  rename(id: string, title: string, now: number): Promise<void>;
  setRoute(id: string, route: string, now: number): Promise<void>;
  remove(id: string): Promise<void>;
  removeAll(): Promise<void>;
  /** Oldest first (`seq` ascending). */
  entries(conversationId: string): Promise<Entry[]>;
  append(e: Omit<Entry, 'seq'>, now: number): Promise<Entry>;
  /** Only a `pending` entry can be finished, and never into `pending`. An absent or empty stamp keeps the stored one. */
  finish(
    id: string,
    patch: { text: string; status: EntryStatus; stamp?: Stamp },
    now: number,
  ): Promise<void>;
  /** At start-up: every `pending` entry becomes `unknown` (D10). Returns how many. */
  recoverPending(now: number): Promise<number>;
}

export type StoreErrorCode = 'invalid' | 'too_large' | 'limit' | 'not_found' | 'store_full' | 'io';

/** One fixed sentence per code. Text written by the user or the model is never put in a message. */
const MESSAGES: Record<StoreErrorCode, string> = {
  invalid: 'The store refused the request because a value was not valid.',
  too_large: 'The store refused the request because a text was longer than the limit.',
  limit: 'The store refused the request because a count limit was reached.',
  not_found: 'The store has no conversation or entry with that id.',
  store_full: 'The store is full. Delete conversations to make room.',
  io: 'The store could not read or write its data.',
};

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode) {
    super(MESSAGES[code]);
    this.code = code;
  }
}
// `name` lives on the prototype so that `code` is the only own enumerable property of an error.
Object.defineProperty(StoreError.prototype, 'name', { value: 'StoreError' });

/** D11. The Rust side checks the same numbers; the limits on text are in code points (input, title) and bytes (answer). */
export const LIMITS = {
  inputChars: 32_000,
  answerBytes: 262_144,
  titleChars: 120,
  conversations: 1000,
  entriesPerConversation: 2000,
} as const;

/** D11: the soft limit for everything the store holds (the text of the entries). */
export const SOFT_LIMIT_BYTES = 256 * 1024 * 1024;
