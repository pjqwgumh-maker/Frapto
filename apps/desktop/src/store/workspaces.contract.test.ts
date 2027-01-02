// SPDX-License-Identifier: Apache-2.0
import { MAX_CWD_CHARS } from '@frapto/app-server-protocol';
import { describe, expect, it, vi } from 'vitest';
import { MemoryWorkspaces } from './memoryWorkspaces';
import { StoreError, type StoreErrorCode } from './types';
import { WORKSPACE_OPS, runWorkspaceVector, type WorkspaceVector } from './testkit.workspaces';
import { WORKSPACE_LIMITS } from './workspaceTypes';
import rawVectors from './vectors/workspace-vectors.json';

const vectors = rawVectors as unknown as WorkspaceVector[];
const CODES: StoreErrorCode[] = ['invalid', 'too_large', 'limit', 'not_found', 'store_full', 'io'];

describe('workspace contract vectors (shared with the Rust crate)', () => {
  it.each(vectors)('workspaces contract: $name', async (vector) => {
    await runWorkspaceVector(new MemoryWorkspaces(), vector);
  });

  it('has the vectors the plan names and is well formed', () => {
    const names = new Set(vectors.map((v) => v.name));
    expect(names.size).toBe(vectors.length);
    for (const name of [
      'touch-new-creates-and-derives-label',
      'touch-existing-updates-last-used-and-keeps-the-rest',
      'the-twenty-first-drops-the-oldest',
      'a-new-path-older-than-all-the-rest-is-kept-and-the-oldest-existing-one-is-dropped',
      'forget-removes-and-is-idempotent',
      'path-length-is-counted-in-code-points',
      'path-with-a-control-or-bidi-character-is-invalid',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const v of vectors) {
      expect(v.steps.length, v.name).toBeGreaterThan(0);
      expect(Array.isArray(v.expect.workspaces), `${v.name} asserts the final list`).toBe(true);
      for (const s of v.steps) {
        expect(WORKSPACE_OPS as readonly string[], v.name).toContain(s.op);
        if (s.error !== undefined) expect(CODES, v.name).toContain(s.error);
      }
    }
    const used = new Set(vectors.flatMap((v) => v.steps.map((s) => s.error)));
    expect(used.has('invalid') && used.has('too_large')).toBe(true);
  });

  it('uses the limits of D9, and the path limit is the protocol cwd limit', () => {
    expect(WORKSPACE_LIMITS).toEqual({ maxWorkspaces: 20, pathChars: 1024, labelChars: 120 });
    expect(WORKSPACE_LIMITS.pathChars).toBe(MAX_CWD_CHARS);
  });
});

describe('MemoryWorkspaces', () => {
  it('returns copies so a caller cannot change what is stored', async () => {
    const store = new MemoryWorkspaces();
    const made = await store.touch('/w/a', 1);
    made.label = 'changed';
    (await store.list())[0]!.path = '/changed';
    expect(await store.list()).toStrictEqual([
      { path: '/w/a', label: 'a', lastUsed: 1, createdAt: 1 },
    ]);
  });

  it('keeps no state outside its own memory and shares none between instances', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const store = new MemoryWorkspaces();
    await store.touch('/w/a', 1);
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(await new MemoryWorkspaces().list()).toEqual([]);
    set.mockRestore();
  });

  it('refuses with a StoreError that holds no part of the path', async () => {
    const store = new MemoryWorkspaces();
    const marker = 'SECRET-PATH-4711';
    const failures = await Promise.all(
      [
        () => store.touch(`/${marker}\n`, 1),
        () => store.touch(`relative/${marker}`, 1),
        () => store.touch(`/${marker}${'x'.repeat(1100)}`, 1),
        () => store.forget(`${marker}\u0000`),
      ].map((f) =>
        f().then(
          () => undefined,
          (e: unknown) => e,
        ),
      ),
    );
    for (const e of failures) {
      expect(e).toBeInstanceOf(StoreError);
      expect((e as StoreError).message).toBe(new StoreError((e as StoreError).code).message);
      expect((e as StoreError).message).not.toContain(marker);
      expect(Object.keys(e as StoreError)).toEqual(['code']);
      expect(JSON.stringify(e)).not.toContain(marker);
    }
  });

  it('reads the path as a plain string only (no getter runs, no coercion)', async () => {
    const store = new MemoryWorkspaces();
    let ran = false;
    const sneaky = {
      toString() {
        ran = true;
        return '/w/x';
      },
    };
    await expect(store.touch(sneaky as never, 1)).rejects.toMatchObject({ code: 'invalid' });
    await expect(store.touch(new String('/w/x') as never, 1)).rejects.toMatchObject({
      code: 'invalid',
    });
    await expect(store.forget(sneaky as never)).rejects.toMatchObject({ code: 'invalid' });
    expect(ran).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('stores a lone surrogate as U+FFFD, as the other side of the bridge would', async () => {
    const store = new MemoryWorkspaces();
    const made = await store.touch('/w/a\ud800b', 1);
    expect(made.path).toBe('/w/a\ufffdb');
    expect(made.label).toBe('a\ufffdb');
    await store.forget('/w/a\ud800b');
    expect(await store.list()).toEqual([]);
  });

  it('lists deterministically whatever the order of the calls', async () => {
    const a = new MemoryWorkspaces();
    const b = new MemoryWorkspaces();
    for (const p of ['/x', '/y', '/z']) await a.touch(p, 5);
    for (const p of ['/z', '/x', '/y']) await b.touch(p, 5);
    expect((await a.list()).map((w) => w.path)).toEqual(['/z', '/y', '/x']);
    expect((await b.list()).map((w) => w.path)).toEqual(['/z', '/y', '/x']);
  });
});
