// SPDX-License-Identifier: Apache-2.0
//
// Runs the shared workspace vectors (vectors/workspace-vectors.json) against any WorkspaceStore. The Rust
// crate `desktop-store` runs the same file through `Store::apply` with the same rules.
//
// File format: an array of { name, note, steps, expect }.
//
// step   = { op, args, returns?, returnsCount?, error? }
//   op       workspaceTouch (args: path, now) | workspaceForget (args: path) | workspaceList (no args)
//   args     named arguments; values of any type reach the store unchanged (a bad type is a test input)
//   returns  the value the call must return (deep, strict; `null` for forget); absent = not checked
//   returnsCount  the length the returned array must have
//   error    the StoreError code the call must fail with; absent = the call must succeed
// expect = { workspaces }: exactly list() after the last step (order included).
// String templates (see testkit.ts): { "$fill": "a", "count": 3 } and { "$cat": [part, ...] }.
//
// Order of checks inside touch/forget (first failure wins): every `invalid` rule (type, absolute form,
// forbidden characters, then `now`), then `too_large` (the length in code points).

import { expect } from 'vitest';
import { expand } from './testkit';
import { StoreError, type StoreErrorCode } from './types';
import type { Workspace, WorkspaceStore } from './workspaceTypes';

export interface WorkspaceStep {
  op: string;
  args: Record<string, unknown>;
  returns?: unknown;
  returnsCount?: number;
  error?: StoreErrorCode;
}

export interface WorkspaceVector {
  name: string;
  note: string;
  steps: WorkspaceStep[];
  expect: { workspaces: Workspace[] };
}

export const WORKSPACE_OPS = ['workspaceTouch', 'workspaceForget', 'workspaceList'] as const;

function call(store: WorkspaceStore, op: string, a: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'workspaceTouch':
      return store.touch(a['path'] as never, a['now'] as never);
    case 'workspaceForget':
      return store.forget(a['path'] as never).then(() => null);
    case 'workspaceList':
      return store.list();
    default:
      throw new Error(`unknown op in vector: ${op}`);
  }
}

export async function runWorkspaceVector(
  store: WorkspaceStore,
  vector: WorkspaceVector,
): Promise<void> {
  for (const [i, step] of vector.steps.entries()) {
    const where = `${vector.name} step ${i} (${step.op})`;
    const args = expand(step.args) as Record<string, unknown>;
    if (step.error !== undefined) {
      const failure = await call(store, step.op, args).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failure, `${where} should fail with ${step.error}`).toBeInstanceOf(StoreError);
      expect((failure as StoreError).code, where).toBe(step.error);
      continue;
    }
    const got = await call(store, step.op, args);
    if (step.returns !== undefined) expect(got, where).toStrictEqual(expand(step.returns));
    if (step.returnsCount !== undefined) {
      expect((got as unknown[]).length, where).toBe(step.returnsCount);
    }
  }
  expect(await store.list(), `${vector.name} final workspaces`).toStrictEqual(
    expand(vector.expect.workspaces),
  );
}
