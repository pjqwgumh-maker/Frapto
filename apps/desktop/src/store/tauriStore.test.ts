// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MemoryStore } from './memoryStore';
import { runVector, UNDEFINED_VALUED_STAMPS, type Vector } from './testkit';
import { createTauriStore, readStoreStatus, type Invoke } from './tauriStore';
import {
  StoreError,
  type ConversationStore,
  type Entry,
  type EntryStatus,
  type Stamp,
  type StoreErrorCode,
} from './types';
import rawVectors from './vectors/store-vectors.json';

const vectors = rawVectors as unknown as Vector[];

const CODES: StoreErrorCode[] = ['invalid', 'too_large', 'limit', 'not_found', 'store_full', 'io'];
const CA = 'a0000000-0000-4000-8000-000000000001';
const EA = 'e0000000-0000-4000-8000-000000000001';
const MARK = 'SECRET MARK 4711';

interface Call {
  cmd: string;
  args: unknown;
}

const conversation = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: CA,
  title: 't',
  route: 'frapto/auto',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: EA,
  conversationId: CA,
  seq: 1,
  role: 'user',
  text: 'hi',
  status: 'complete',
  createdAt: 1,
  ...over,
});

/** Answers every command with a valid result of the right shape, and records what it was asked. */
function recorder(): { invoke: Invoke; calls: Call[] } {
  const calls: Call[] = [];
  const invoke: Invoke = (cmd, args) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case 'store_list':
        return Promise.resolve([conversation()]);
      case 'store_create':
        return Promise.resolve(conversation());
      case 'store_entries':
        return Promise.resolve([entry()]);
      case 'store_append':
        return Promise.resolve(entry());
      case 'store_recover_pending':
        return Promise.resolve(2);
      case 'store_status':
        return Promise.resolve({ available: true, recovered: 0 });
      default:
        return Promise.resolve(null);
    }
  };
  return { invoke, calls };
}

const STAMP: Stamp = {
  route: 'frapto/auto',
  target: 'p/m',
  attempts: 2,
  fallbackReason: 'timeout',
};

/** Every method once, with the command and arguments the wire format documents for it. */
const CASES: Array<{
  name: string;
  run: (s: ConversationStore) => Promise<unknown>;
  cmd: string;
  args: unknown;
}> = [
  { name: 'list', run: (s) => s.list(), cmd: 'store_list', args: {} },
  {
    name: 'create',
    run: (s) => s.create({ id: CA, title: 'T', route: 'frapto/auto' }, 5),
    cmd: 'store_create',
    args: { args: { id: CA, title: 'T', route: 'frapto/auto', now: 5 } },
  },
  {
    name: 'rename',
    run: (s) => s.rename(CA, 'New', 6),
    cmd: 'store_rename',
    args: { args: { id: CA, title: 'New', now: 6 } },
  },
  {
    name: 'setRoute',
    run: (s) => s.setRoute(CA, 'route:fast', 7),
    cmd: 'store_set_route',
    args: { args: { id: CA, route: 'route:fast', now: 7 } },
  },
  { name: 'remove', run: (s) => s.remove(CA), cmd: 'store_remove', args: { args: { id: CA } } },
  { name: 'removeAll', run: (s) => s.removeAll(), cmd: 'store_remove_all', args: {} },
  {
    name: 'entries',
    run: (s) => s.entries(CA),
    cmd: 'store_entries',
    args: { args: { conversationId: CA } },
  },
  {
    name: 'append',
    run: (s) =>
      s.append(
        {
          id: EA,
          conversationId: CA,
          role: 'answer',
          text: 'x',
          status: 'pending',
          stamp: STAMP,
          createdAt: 8,
        },
        9,
      ),
    cmd: 'store_append',
    args: {
      args: {
        entry: {
          id: EA,
          conversationId: CA,
          role: 'answer',
          text: 'x',
          status: 'pending',
          stamp: STAMP,
          createdAt: 8,
        },
        now: 9,
      },
    },
  },
  {
    name: 'finish',
    run: (s) => s.finish(EA, { text: 'done', status: 'complete', stamp: STAMP }, 10),
    cmd: 'store_finish',
    args: { args: { id: EA, patch: { text: 'done', status: 'complete', stamp: STAMP }, now: 10 } },
  },
  {
    name: 'recoverPending',
    run: (s) => s.recoverPending(11),
    cmd: 'store_recover_pending',
    args: { args: { now: 11 } },
  },
];

/** What crosses IPC is JSON: the same round trip the real invoke does. */
const wire = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/**
 * A stand-in for the Rust commands: it takes the command name and `{args}` exactly as the shell would,
 * runs the same operation on a MemoryStore and rejects with the error CODE as a plain string (the only
 * thing the Rust commands return on failure). It has its own command table, so it does not share the
 * mapping under test.
 */
interface ShellArgs {
  id: string;
  title: string;
  route: string;
  now: number;
  conversationId: string;
  entry: Omit<Entry, 'seq'>;
  patch: { text: string; status: EntryStatus; stamp?: Stamp };
}

function fakeShell(store: MemoryStore): Invoke {
  return async (cmd, args) => {
    const a = ((wire(args) as { args?: ShellArgs }).args ?? {}) as ShellArgs;
    try {
      switch (cmd) {
        case 'store_list':
          return wire(await store.list());
        case 'store_create':
          return wire(await store.create({ id: a.id, title: a.title, route: a.route }, a.now));
        case 'store_rename':
          return await store.rename(a.id, a.title, a.now);
        case 'store_set_route':
          return await store.setRoute(a.id, a.route, a.now);
        case 'store_remove':
          return await store.remove(a.id);
        case 'store_remove_all':
          return await store.removeAll();
        case 'store_entries':
          return wire(await store.entries(a.conversationId));
        case 'store_append':
          return wire(await store.append(a.entry, a.now));
        case 'store_finish':
          return await store.finish(a.id, a.patch, a.now);
        case 'store_recover_pending':
          return await store.recoverPending(a.now);
        default:
          throw new Error(`the fake shell has no command ${cmd}`);
      }
    } catch (e) {
      if (e instanceof StoreError) throw e.code;
      throw e;
    }
  };
}

describe('TauriStore: the wire format', () => {
  it.each(CASES)(
    'each store method invokes exactly its command with the documented argument names: $name',
    async (c) => {
      const { invoke, calls } = recorder();
      await c.run(createTauriStore(invoke));
      expect(calls).toEqual([{ cmd: c.cmd, args: c.args }]);
    },
  );

  it('covers every method of the ConversationStore interface', () => {
    const { invoke } = recorder();
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(createTauriStore(invoke)))
      .concat(Object.getOwnPropertyNames(createTauriStore(invoke)))
      .filter((m) => m !== 'constructor');
    expect(methods.sort()).toEqual(CASES.map((c) => c.name).sort());
  });

  it('no method passes raw sql or a file path', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    for (const c of CASES) await c.run(store);
    expect(calls).toHaveLength(CASES.length);
    const FORBIDDEN_KEY = /sql|query|path|file|dir|statement|exec|pragma|url/i;
    const keys = (v: unknown): string[] =>
      typeof v === 'object' && v !== null
        ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)])
        : [];
    for (const { cmd, args } of calls) {
      expect(cmd, cmd).toMatch(/^store_[a-z_]+$/);
      expect(cmd, cmd).not.toMatch(/sql|query|exec|path|file/);
      for (const k of keys(args)) expect(k, `${cmd} argument ${k}`).not.toMatch(FORBIDDEN_KEY);
    }
  });

  it('only store_* commands exist and the list is the one the capability grants', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    for (const c of CASES) await c.run(store);
    await readStoreStatus(invoke);
    expect([...new Set(calls.map((c) => c.cmd))].sort()).toEqual(
      [
        'store_append',
        'store_create',
        'store_entries',
        'store_finish',
        'store_list',
        'store_recover_pending',
        'store_remove',
        'store_remove_all',
        'store_rename',
        'store_set_route',
        'store_status',
      ].sort(),
    );
  });

  it('makes every string well formed before it is sent (a lone surrogate would make the JSON unparseable for serde)', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    await store.create({ id: CA, title: 'a\ud800b', route: 'frapto/auto' }, 1);
    await store.rename(CA, '\udc00x', 2);
    await store.append(
      {
        id: EA,
        conversationId: CA,
        role: 'user',
        text: 'ok \ud83d\ude00 bad \ud83d end \ude00',
        status: 'pending',
        createdAt: 3,
      },
      3,
    );
    await store.finish(EA, { text: 'z\ud800', status: 'complete' }, 4);
    const sent = calls.map((c) => JSON.stringify(c.args)).join('\n');
    // a well formed string never contains a lone surrogate escape
    expect(sent).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/i);
    expect(sent).not.toMatch(/(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i);
    expect(JSON.stringify(calls[0]?.args)).toContain('a\ufffdb');
    expect(JSON.stringify(calls[2]?.args)).toContain('ok \ud83d\ude00 bad \ufffd end \ufffd');
  });

  it('leaves values that are not strings alone (the shell decides what is invalid)', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    await store.rename(CA, 'x', '5' as never);
    await store.remove(42 as never);
    expect(calls.map((c) => c.args)).toEqual([
      { args: { id: CA, title: 'x', now: '5' } },
      { args: { id: 42 } },
    ]);
  });

  it('refuses a stamp with an undefined-valued key, as MemoryStore does, and sends nothing', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    for (const stamp of UNDEFINED_VALUED_STAMPS) {
      await expect(
        store.append(
          {
            id: EA,
            conversationId: CA,
            role: 'answer',
            text: 'x',
            status: 'complete',
            createdAt: 1,
            stamp: stamp as never,
          },
          1,
        ),
      ).rejects.toMatchObject({ code: 'invalid' });
      await expect(
        store.finish(EA, { text: 'x', status: 'complete', stamp: stamp as never }, 1),
      ).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(calls).toEqual([]);
  });

  it('does not run a getter on the caller’s entry (only own data properties are read)', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    let ran = false;
    const hostile = {
      id: EA,
      conversationId: CA,
      role: 'user',
      status: 'pending',
      createdAt: 1,
      get text(): string {
        ran = true;
        return 'x';
      },
    };
    await store.append(hostile as never, 1);
    expect(ran).toBe(false);
    expect(calls[0]?.args).toEqual({
      args: {
        entry: { id: EA, conversationId: CA, role: 'user', status: 'pending', createdAt: 1 },
        now: 1,
      },
    });
  });

  it('sends only the fields of the wire format (an extra property of the caller’s object stays home)', async () => {
    const { invoke, calls } = recorder();
    const store = createTauriStore(invoke);
    await store.append(
      {
        id: EA,
        conversationId: CA,
        role: 'user',
        text: 'x',
        status: 'pending',
        createdAt: 1,
        sql: 'DROP TABLE entries',
        path: '/etc/passwd',
      } as never,
      1,
    );
    await store.finish(EA, { text: 'x', status: 'complete', path: '/x' } as never, 2);
    expect(JSON.stringify(calls)).not.toMatch(/DROP|passwd|"path"|"sql"/);
  });
});

describe('TauriStore: errors', () => {
  it.each(CODES)('a rejection with the code %s becomes that StoreError', async (code) => {
    const store = createTauriStore(() => Promise.reject(code));
    const failure = await store.list().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(StoreError);
    expect((failure as StoreError).code).toBe(code);
  });

  it('an invoke rejection becomes a StoreError with a fixed message and no payload text', async () => {
    const rejections: unknown[] = [
      `error returned from database: near "${MARK}": syntax error`,
      new Error(`open /home/user/.local/share/${MARK}/desktop.db failed`),
      { message: MARK, code: 5 },
      `invalid: ${MARK}`,
      `${MARK} invalid`,
      `command store_create missing required key args ${MARK}`,
      '',
      null,
      undefined,
      42,
      ['invalid'],
      { toString: () => 'invalid' },
    ];
    for (const r of rejections) {
      const store = createTauriStore(() => Promise.reject(r));
      for (const c of CASES) {
        const failure = await c.run(store).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(failure, `${String(c.name)} / ${JSON.stringify(r)}`).toBeInstanceOf(StoreError);
        const err = failure as StoreError;
        expect(err.code).toBe('io');
        expect(err.message).toBe(new StoreError('io').message);
        expect(
          JSON.stringify(Object.getOwnPropertyNames(err).map((k) => (err as never)[k])),
        ).not.toContain(MARK);
        expect(String(err.stack)).not.toContain(MARK);
        expect(err.cause).toBeUndefined();
      }
    }
  });

  it('an invoke that throws instead of returning a promise is an io error too', async () => {
    const store = createTauriStore(() => {
      throw new Error(MARK);
    });
    const failure = await store.list().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(StoreError);
    expect((failure as StoreError).code).toBe('io');
    expect((failure as StoreError).message).not.toContain(MARK);
  });

  it('a hostile rejection value that throws on inspection is still an io error', async () => {
    const hostile = new Proxy(
      {},
      {
        get(): never {
          throw new Error(MARK);
        },
      },
    );
    const store = createTauriStore(() => Promise.reject(hostile));
    const failure = await store.remove(CA).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((failure as StoreError).code).toBe('io');
  });
});

describe('TauriStore: what comes back', () => {
  const answering = (result: unknown): ConversationStore =>
    createTauriStore(() => Promise.resolve(result));

  it('returns conversations and entries as plain data with only the known fields', async () => {
    const store = createTauriStore(async (cmd) =>
      cmd === 'store_list'
        ? [conversation({ extra: MARK })]
        : [entry({ stamp: STAMP, extra: MARK })],
    );
    expect(await store.list()).toEqual([conversation()]);
    expect(await store.entries(CA)).toEqual([entry({ stamp: STAMP })]);
  });

  it.each([
    ['not an array', {}],
    ['null', null],
    ['an element that is not an object', [1]],
    ['a title that is not a string', [conversation({ title: 5 })]],
    ['a bad id', [conversation({ id: '../../x' })]],
    ['a negative time', [conversation({ updatedAt: -1 })]],
    ['a fractional time', [conversation({ createdAt: 1.5 })]],
    ['a route that fails the name check', [conversation({ route: 'a b' })]],
    ['a missing field', [{ id: CA }]],
  ])('list: a reply with %s is an io error (and never shown)', async (_n, reply) => {
    const failure = await answering(reply)
      .list()
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(failure).toBeInstanceOf(StoreError);
    expect((failure as StoreError).code).toBe('io');
  });

  it.each([
    ['not an array', 'x'],
    ['seq 0', [entry({ seq: 0 })]],
    ['an unknown status', [entry({ status: 'done' })]],
    ['an unknown role', [entry({ role: 'system' })]],
    ['text that is not a string', [entry({ text: { toString: MARK } })]],
    ['a stamp with an unknown key', [entry({ stamp: { route: 'a/b', sql: 'x' } })]],
  ])('entries: a reply with %s is an io error', async (_n, reply) => {
    const failure = await answering(reply)
      .entries(CA)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect((failure as StoreError).code).toBe('io');
  });

  it('create and append: a malformed reply is an io error; recoverPending must answer a count', async () => {
    const c = await answering('nope')
      .create({ id: CA, title: 'a', route: 'frapto/auto' }, 1)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect((c as StoreError).code).toBe('io');
    const a = await answering(null)
      .append(
        { id: EA, conversationId: CA, role: 'user', text: 'x', status: 'pending', createdAt: 1 },
        1,
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect((a as StoreError).code).toBe('io');
    for (const bad of ['3', -1, 1.5, null, {}]) {
      const r = await answering(bad)
        .recoverPending(1)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect((r as StoreError).code, JSON.stringify(bad)).toBe('io');
    }
    expect(await answering(0).recoverPending(1)).toBe(0);
    expect(await answering(7).recoverPending(1)).toBe(7);
  });
});

describe('readStoreStatus', () => {
  it('reads availability and the number of entries recovered at start-up', async () => {
    expect(
      await readStoreStatus(async () => ({ available: true, recovered: 3, extra: MARK })),
    ).toEqual({ available: true, recovered: 3 });
    expect(await readStoreStatus(async () => ({ available: false, recovered: 0 }))).toEqual({
      available: false,
      recovered: 0,
    });
  });

  it('is "unavailable" for any failure or odd reply, and never throws', async () => {
    const down = { available: false, recovered: 0 };
    expect(await readStoreStatus(() => Promise.reject(new Error(MARK)))).toEqual(down);
    expect(
      await readStoreStatus(() => {
        throw new Error(MARK);
      }),
    ).toEqual(down);
    for (const bad of [null, 'yes', {}, { available: 'true', recovered: 0 }, { available: true }]) {
      expect(await readStoreStatus(async () => bad), JSON.stringify(bad)).toEqual(down);
    }
    expect(await readStoreStatus(async () => ({ available: true, recovered: -1 }))).toEqual(down);
  });

  it('asks store_status with no arguments', async () => {
    const { invoke, calls } = recorder();
    await readStoreStatus(invoke);
    expect(calls).toEqual([{ cmd: 'store_status', args: {} }]);
  });
});

describe('TauriStore: the shared contract vectors through a fake shell', () => {
  it.each(vectors)(
    'the contract vectors pass against a fake invoke backed by MemoryStore semantics: $name',
    async (vector) => {
      await runVector(createTauriStore(fakeShell(new MemoryStore())), vector);
    },
  );

  it('the fake shell is not vacuous: the vectors fail when it changes a result', async () => {
    const lying =
      (inner: Invoke): Invoke =>
      async (cmd, args) => {
        const r = await inner(cmd, args);
        return cmd === 'store_list' && Array.isArray(r) ? r.slice(1) : r;
      };
    const first = vectors.find((v) => v.name === 'create-and-list-orders-by-updated');
    expect(first).toBeDefined();
    await expect(
      runVector(createTauriStore(lying(fakeShell(new MemoryStore()))), first as Vector),
    ).rejects.toThrow();
  });
});
