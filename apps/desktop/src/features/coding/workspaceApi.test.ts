// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceError, createTauriWorkspaceApi } from './workspaceApi';

/** A shell stand-in: answers by command, records what it was asked. */
function shell(answers: Record<string, unknown>) {
  const seen: { cmd: string; args: unknown }[] = [];
  const invoke = vi.fn(async (cmd: string, args: unknown) => {
    seen.push({ cmd, args });
    const a = answers[cmd];
    if (a instanceof Error) throw a;
    if (typeof a === 'function') return (a as () => unknown)();
    if (a && typeof a === 'object' && '__reject' in a) throw (a as { __reject: unknown }).__reject;
    return a;
  });
  return { invoke, seen };
}
const rejecting = (v: unknown) => ({ __reject: v });

describe('createTauriWorkspaceApi: what goes over the wire', () => {
  it('sends fixed command names, and only a path (never a label, a time or a flag)', async () => {
    const { invoke, seen } = shell({
      node_check: { ok: true, major: 22 },
      workspace_pick: { path: '/home/a/p', label: 'p' },
      workspace_check: { isGit: true },
      workspace_list: [],
      workspace_touch: { path: '/home/a/p', label: 'p', lastUsed: 2, createdAt: 1, usable: true },
      workspace_forget: null,
    });
    const api = createTauriWorkspaceApi(invoke);
    await api.nodeCheck();
    await api.pick();
    await api.check('/home/a/p');
    await api.list();
    await api.touch('/home/a/p');
    await api.forget('/home/a/p');
    expect(seen).toEqual([
      { cmd: 'node_check', args: {} },
      { cmd: 'workspace_pick', args: {} },
      { cmd: 'workspace_check', args: { path: '/home/a/p' } },
      { cmd: 'workspace_list', args: {} },
      { cmd: 'workspace_touch', args: { path: '/home/a/p' } },
      { cmd: 'workspace_forget', args: { path: '/home/a/p' } },
    ]);
  });

  it('keeps the chosen path byte for byte (it must equal what Rust stored as allowed)', async () => {
    const odd = '/home/a/\u202Ep r\u0000oj ';
    const { invoke } = shell({ workspace_pick: { path: odd, label: 'x' } });
    expect((await createTauriWorkspaceApi(invoke).pick())?.path).toBe(odd);
  });
});

describe('createTauriWorkspaceApi: what comes back is rebuilt, not trusted', () => {
  it('node_check: ok is a boolean, the major a small whole number or absent', async () => {
    const ask = (v: unknown) =>
      createTauriWorkspaceApi(shell({ node_check: v }).invoke).nodeCheck();
    expect(await ask({ ok: true, major: 22 })).toEqual({ ok: true, major: 22 });
    expect(await ask({ ok: false })).toEqual({ ok: false });
    expect(await ask({ ok: false, major: 20, extra: '/secret' })).toEqual({ ok: false, major: 20 });
    for (const bad of [null, 'ok', { ok: 'true' }, { ok: 1 }, [], {}]) {
      await expect(ask(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'io' });
    }
    expect(await ask({ ok: true, major: -1 })).toEqual({ ok: true });
    expect(await ask({ ok: true, major: 1.5 })).toEqual({ ok: true });
    expect(await ask({ ok: true, major: 'twenty' })).toEqual({ ok: true });
  });

  it('pick: null is "the person closed the window"; anything else must be a path and a label', async () => {
    const ask = (v: unknown) => createTauriWorkspaceApi(shell({ workspace_pick: v }).invoke).pick();
    expect(await ask(null)).toBeNull();
    expect(await ask({ path: '/a/b', label: 'b', junk: 1 })).toEqual({ path: '/a/b', label: 'b' });
    for (const bad of [
      undefined,
      'x',
      { path: '', label: 'x' },
      { path: '/a' },
      { path: 1, label: 'a' },
    ])
      await expect(ask(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'io' });
    await expect(ask({ path: '/a'.padEnd(1026, 'x'), label: 'a' })).rejects.toMatchObject({
      code: 'io',
    });
  });

  it('check: isGit must be a real boolean', async () => {
    const ask = (v: unknown) =>
      createTauriWorkspaceApi(shell({ workspace_check: v }).invoke).check('/a');
    expect(await ask({ isGit: false })).toEqual({ isGit: false });
    for (const bad of [{ isGit: 'false' }, { isGit: 0 }, {}, null, 'git'])
      await expect(ask(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'io' });
  });

  it('list: at most 20 rows, each fully shaped; an unusable row stays in the list', async () => {
    const row = (i: number, usable = true) => ({
      path: `/w/${i}`,
      label: `${i}`,
      lastUsed: i,
      createdAt: i,
      usable,
    });
    const ask = (v: unknown) => createTauriWorkspaceApi(shell({ workspace_list: v }).invoke).list();
    const got = await ask([row(1), row(2, false)]);
    expect(got.map((g) => [g.path, g.usable])).toEqual([
      ['/w/1', true],
      ['/w/2', false],
    ]);
    await expect(ask(Array.from({ length: 21 }, (_, i) => row(i)))).rejects.toMatchObject({
      code: 'io',
    });
    await expect(ask([row(1), { path: '/x' }])).rejects.toMatchObject({ code: 'io' });
    await expect(ask({ 0: row(1) })).rejects.toMatchObject({ code: 'io' });
    await expect(ask([{ ...row(1), usable: 'yes' }])).rejects.toMatchObject({ code: 'io' });
  });

  it('a getter or a prototype value in a reply is not read', async () => {
    const trap = Object.create({ ok: true });
    await expect(
      createTauriWorkspaceApi(shell({ node_check: trap }).invoke).nodeCheck(),
    ).rejects.toMatchObject({ code: 'io' });
    const getter = {
      get ok() {
        throw new Error('ran');
      },
    };
    await expect(
      createTauriWorkspaceApi(shell({ node_check: getter }).invoke).nodeCheck(),
    ).rejects.toMatchObject({ code: 'io' });
  });
});

describe('createTauriWorkspaceApi: failures are fixed codes and carry no text', () => {
  it('a rejection that is exactly a code becomes that code; everything else is io', async () => {
    const ask = (r: unknown) =>
      createTauriWorkspaceApi(shell({ workspace_check: rejecting(r) }).invoke).check('/a');
    for (const code of ['not_found', 'refused', 'invalid', 'too_large', 'io'] as const)
      await expect(ask(code)).rejects.toMatchObject({ code });
    for (const other of [
      'not_running',
      'REFUSED',
      '/home/secret/path',
      new Error('/home/x'),
      { a: 1 },
      7,
    ])
      await expect(ask(other)).rejects.toMatchObject({ code: 'io' });
  });

  it('the error never holds the text of what failed', async () => {
    const api = createTauriWorkspaceApi(
      shell({ workspace_check: rejecting('/home/secret/project token=abc') }).invoke,
    );
    const e = await api.check('/home/secret/project').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WorkspaceError);
    expect(String((e as Error).message) + JSON.stringify(e)).not.toMatch(/secret|token|abc/);
    expect((e as Error & { cause?: unknown }).cause).toBeUndefined();
  });

  it('a command that throws synchronously is io as well', async () => {
    const api = createTauriWorkspaceApi(() => {
      throw new Error('boom /x');
    });
    await expect(api.list()).rejects.toMatchObject({ code: 'io' });
  });
});
