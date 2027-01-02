// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ANSWER_BYTES } from '../chat/runTurn';
import { MemoryStore } from './memoryStore';
import { OPS, runVector, UNDEFINED_VALUED_STAMPS, type Vector } from './testkit';
import { LIMITS, SOFT_LIMIT_BYTES, StoreError, type StoreErrorCode } from './types';
import rawVectors from './vectors/store-vectors.json';

const vectors = rawVectors as unknown as Vector[];

const CODES: StoreErrorCode[] = ['invalid', 'too_large', 'limit', 'not_found', 'store_full', 'io'];
const CA = 'a0000000-0000-4000-8000-000000000001';
const E = (n: number): string => `e0000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

afterEach(() => vi.restoreAllMocks());

describe('store contract vectors (shared with the Rust crate)', () => {
  it.each(vectors)('store contract: $name', async (vector) => {
    await runVector(new MemoryStore(), vector);
  });

  it('has every vector the plan names', () => {
    const names = new Set(vectors.map((v) => v.name));
    for (const name of [
      'create-and-list-orders-by-updated',
      'append-assigns-increasing-seq',
      'finish-updates-text-status-and-stamp',
      'finish-on-missing-id-is-not-found',
      'remove-deletes-entries-too',
      'remove-all-clears-everything',
      'recover-pending-marks-unknown-and-counts',
      'input-over-limit-rejected',
      'answer-over-limit-rejected',
      'title-with-control-chars-rejected',
      'too-many-conversations-rejected',
      'too-many-entries-rejected',
      'rename-trims-and-caps-title',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    expect(names.size).toBe(vectors.length);
  });

  it('is well formed: known ops, known error codes, and every vector asserts a final state', () => {
    for (const v of vectors) {
      expect(v.steps.length, v.name).toBeGreaterThan(0);
      expect(Object.keys(v.expect).length, `${v.name} asserts nothing at the end`).toBeGreaterThan(
        0,
      );
      for (const s of v.steps) {
        expect(OPS as readonly string[], v.name).toContain(s.op);
        if (s.error !== undefined) expect(CODES, v.name).toContain(s.error);
      }
    }
  });

  it('exercises every error code the memory store can produce', () => {
    const used = new Set(vectors.flatMap((v) => v.steps.map((s) => s.error)));
    for (const code of ['invalid', 'too_large', 'limit', 'not_found'] as const) {
      expect(used.has(code), code).toBe(true);
    }
  });

  it('uses the limits of D11', () => {
    expect(LIMITS).toEqual({
      inputChars: 32_000,
      answerBytes: 262_144,
      titleChars: 120,
      conversations: 1000,
      entriesPerConversation: 2000,
    });
    expect(LIMITS.answerBytes).toBe(MAX_ANSWER_BYTES);
  });
});

describe('StoreError', () => {
  it('messages never contain entry text', async () => {
    const marker = 'SECRET MARK 4711';
    const store = new MemoryStore();
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    await store.append(
      { id: E(1), conversationId: CA, role: 'answer', text: '', status: 'pending', createdAt: 1 },
      1,
    );
    const big = marker + 'x'.repeat(LIMITS.inputChars);
    const attempts: Array<() => Promise<unknown>> = [
      () => store.create({ id: CA, title: marker, route: 'frapto/auto' }, 2), // duplicate
      () => store.create({ id: E(5), title: `${marker}\n`, route: 'frapto/auto' }, 2), // control char
      () => store.rename(CA, `${marker}\u0000`, 2),
      () => store.rename(E(7), marker, 2), // not found
      () => store.setRoute(CA, `${marker} bad route`, 2),
      () =>
        store.append(
          {
            id: E(2),
            conversationId: CA,
            role: 'user',
            text: big,
            status: 'complete',
            createdAt: 2,
          },
          2,
        ),
      () =>
        store.append(
          {
            id: E(3),
            conversationId: CA,
            role: 'user',
            text: marker,
            status: 'weird' as never,
            createdAt: 2,
          },
          2,
        ),
      () =>
        store.append(
          {
            id: E(4),
            conversationId: E(9),
            role: 'user',
            text: marker,
            status: 'complete',
            createdAt: 2,
          },
          2,
        ),
      () => store.finish(E(8), { text: marker, status: 'complete' }, 2),
      () => store.finish(E(1), { text: marker, status: 'pending' as never }, 2),
      () =>
        store.finish(
          E(1),
          { text: marker, status: 'complete', stamp: { route: marker } as never },
          2,
        ),
    ];
    const errors: StoreError[] = [];
    for (const attempt of attempts) {
      const e = await attempt().then(
        () => undefined,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(StoreError);
      errors.push(e as StoreError);
    }
    expect(new Set(errors.map((e) => e.code)).size).toBeGreaterThanOrEqual(3);
    for (const e of errors) {
      expect(e.message).toBe(new StoreError(e.code).message);
      expect(e.message).not.toContain(marker);
      expect(e.stack ?? '').not.toContain(marker);
      expect(e.name).toBe('StoreError');
      expect(Object.keys(e)).toEqual(['code']);
      expect(e.cause).toBeUndefined();
      expect(JSON.stringify(e)).not.toContain(marker);
    }
  });

  it('has a distinct fixed sentence per code', () => {
    const messages = CODES.map((c) => new StoreError(c).message);
    expect(new Set(messages).size).toBe(CODES.length);
    for (const m of messages) expect(m.length).toBeGreaterThan(10);
  });
});

describe('MemoryStore', () => {
  it('returns copies so callers cannot mutate stored entries', async () => {
    const store = new MemoryStore();
    const stamp = { route: 'work', attempts: 2 };
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    const input = {
      id: E(1),
      conversationId: CA,
      role: 'answer' as const,
      text: 'original',
      status: 'complete' as const,
      stamp,
      createdAt: 2,
    };
    const returned = await store.append(input, 2);
    // mutating what was passed in, what came back, and what is listed must not reach the store
    input.text = 'changed-by-input';
    stamp.route = 'changed-stamp';
    returned.text = 'changed-by-returned';
    returned.stamp!.route = 'changed-returned-stamp';
    const first = await store.entries(CA);
    first[0]!.text = 'changed-by-list';
    first[0]!.stamp!.attempts = 9;
    first.pop();
    const conversations = await store.list();
    conversations[0]!.title = 'changed-title';
    conversations.pop();
    const again = await store.entries(CA);
    expect(again).toStrictEqual([
      {
        id: E(1),
        conversationId: CA,
        seq: 1,
        role: 'answer',
        text: 'original',
        status: 'complete',
        stamp: { route: 'work', attempts: 2 },
        createdAt: 2,
      },
    ]);
    expect((await store.list())[0]!.title).toBe('a');
  });

  it('copies the patch of finish too', async () => {
    const store = new MemoryStore();
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    await store.append(
      { id: E(1), conversationId: CA, role: 'answer', text: '', status: 'pending', createdAt: 2 },
      2,
    );
    const stamp = { route: 'work' };
    await store.finish(E(1), { text: 't', status: 'complete', stamp }, 3);
    stamp.route = 'changed';
    expect((await store.entries(CA))[0]!.stamp).toStrictEqual({ route: 'work' });
  });

  it('keeps no state outside its own memory (no localStorage, no IndexedDB)', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const store = new MemoryStore();
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    await store.append(
      { id: E(1), conversationId: CA, role: 'user', text: 'x', status: 'complete', createdAt: 2 },
      2,
    );
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    // a second store does not see the first one's data
    expect(await new MemoryStore().list()).toEqual([]);
  });

  it('refuses writes with store_full once the soft size limit is reached, and frees room on remove', async () => {
    expect(SOFT_LIMIT_BYTES).toBe(256 * 1024 * 1024);
    const store = new MemoryStore({ softLimitBytes: 1000 });
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    const entry = (n: number, text: string, status: 'complete' | 'pending' = 'complete') => ({
      id: E(n),
      conversationId: CA,
      role: 'answer' as const,
      text,
      status,
      createdAt: 2,
    });
    await store.append(entry(1, 'a'.repeat(600)), 2);
    await store.append(entry(2, '', 'pending'), 3);
    await expect(store.append(entry(3, 'b'.repeat(500)), 4)).rejects.toMatchObject({
      code: 'store_full',
    });
    await expect(
      store.finish(E(2), { text: 'c'.repeat(500), status: 'complete' }, 5),
    ).rejects.toMatchObject({ code: 'store_full' });
    // the refused write stored nothing and left the entry pending
    expect((await store.entries(CA)).map((e) => [e.id, e.status, e.text.length])).toEqual([
      [E(1), 'complete', 600],
      [E(2), 'pending', 0],
    ]);
    await store.finish(E(2), { text: 'c'.repeat(300), status: 'complete' }, 6); // fits
    await store.remove(CA);
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 7);
    await store.append(entry(1, 'd'.repeat(900)), 8); // room again
    await store.removeAll();
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 9);
    await store.append(entry(1, 'e'.repeat(900)), 10);
  });

  // Review M1. The two stores do not count the soft limit in the same unit, on purpose: the SQLite store
  // counts the bytes its file holds (pages in use, so the empty schema already weighs a few KiB) plus the new
  // text; this double counts the bytes of entry text alone. The shared vectors therefore never use a
  // small soft limit; each side pins its own unit (desktop-store/src/tests.rs has the page-based twin).
  it('refuses a stamp with an undefined-valued key (the wire would drop it and call it "no stamp")', async () => {
    const store = new MemoryStore();
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    for (const stamp of UNDEFINED_VALUED_STAMPS) {
      await expect(
        store.append(
          {
            id: E(1),
            conversationId: CA,
            role: 'answer',
            text: 'x',
            status: 'complete',
            createdAt: 2,
            stamp: stamp as never,
          },
          2,
        ),
      ).rejects.toMatchObject({ code: 'invalid' });
    }
    await store.append(
      { id: E(2), conversationId: CA, role: 'answer', text: 'p', status: 'pending', createdAt: 2 },
      3,
    );
    for (const stamp of UNDEFINED_VALUED_STAMPS) {
      await expect(
        store.finish(E(2), { text: 'x', status: 'complete', stamp: stamp as never }, 4),
      ).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(await store.entries(CA)).toHaveLength(1);
  });

  it('counts only the bytes of entry text against the soft limit (no page overhead, unlike the SQLite store)', async () => {
    const store = new MemoryStore({ softLimitBytes: 1000 });
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    const entry = (n: number, text: string) => ({
      id: E(n),
      conversationId: CA,
      role: 'answer' as const,
      text,
      status: 'complete' as const,
      createdAt: 2,
    });
    await store.append(entry(1, 'a'.repeat(1000)), 2); // exactly the limit: fits
    await expect(store.append(entry(2, 'b'), 3)).rejects.toMatchObject({ code: 'store_full' });
    const other = new MemoryStore({ softLimitBytes: 1000 });
    await other.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    await expect(other.append(entry(1, 'a'.repeat(1001)), 2)).rejects.toMatchObject({
      code: 'store_full',
    });
    // titles, routes and stamps are not counted at all
    await other.append(entry(2, 'a'.repeat(1000)), 3);
  });

  it('counts the soft limit in bytes, not characters', async () => {
    const store = new MemoryStore({ softLimitBytes: 1000 });
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    // 400 emoji = 1600 bytes > 1000 even though it is only 400 characters
    await expect(
      store.append(
        {
          id: E(1),
          conversationId: CA,
          role: 'answer',
          text: '\u{1F600}'.repeat(400),
          status: 'complete',
          createdAt: 2,
        },
        2,
      ),
    ).rejects.toMatchObject({ code: 'store_full' });
  });

  it('stores lone surrogates as U+FFFD, as the other side of the bridge would', async () => {
    const store = new MemoryStore();
    await store.create({ id: CA, title: 'a\ud800b', route: 'frapto/auto' }, 1);
    await store.append(
      {
        id: E(1),
        conversationId: CA,
        role: 'answer',
        text: 'x\udc00y',
        status: 'pending',
        createdAt: 2,
      },
      2,
    );
    await store.finish(E(1), { text: 'p\ud83dq', status: 'partial' }, 3);
    expect((await store.list())[0]!.title).toBe('a\ufffdb');
    expect((await store.entries(CA))[0]!.text).toBe('p\ufffdq');
  });

  it('refuses arguments that are not objects at all', async () => {
    const store = new MemoryStore();
    await expect(store.create(null as never, 1)).rejects.toMatchObject({ code: 'invalid' });
    await expect(store.create('x' as never, 1)).rejects.toMatchObject({ code: 'invalid' });
    await expect(store.append(undefined as never, 1)).rejects.toMatchObject({ code: 'invalid' });
    await store.create({ id: CA, title: 'a', route: 'frapto/auto' }, 1);
    await expect(store.finish(E(1), null as never, 2)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('reads only own data properties of its arguments (no getters, no prototype)', async () => {
    const store = new MemoryStore();
    let getterRan = false;
    const sneaky = {
      id: CA,
      get title() {
        getterRan = true;
        return 'from getter';
      },
      route: 'frapto/auto',
    };
    await expect(store.create(sneaky, 1)).rejects.toMatchObject({ code: 'invalid' });
    expect(getterRan).toBe(false);
    const inherited = Object.create({ id: CA, title: 't', route: 'frapto/auto' }) as never;
    await expect(store.create(inherited, 1)).rejects.toMatchObject({ code: 'invalid' });
    expect(await store.list()).toEqual([]);
  });
});
