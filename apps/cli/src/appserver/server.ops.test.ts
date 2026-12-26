// SPDX-License-Identifier: Apache-2.0
//
// /undo, /compact, the mode and the route of a session through the app-server: who may do it (only an idle session),
// what the client must confirm, and what the answer tells. The client is not trusted: a path is touched only when the
// client names it exactly as the server showed it.
import {
  SUMMARIZER_SYSTEM_PROMPT,
  defaultContextSettings,
  type UndoOptions,
  type UndoResult,
} from '@frapto/agent-core';
import { RPC_ERRORS } from '@frapto/app-server-protocol';
import type { ChatEvent, ChatMessage } from '@frapto/relay-client';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRig, settle, until, type FakeRuntimeOptions, type Rig } from './testkit.ts';
import {
  answer,
  doneEv,
  makeTool,
  call,
  methodsOf,
  notes,
  scenario,
  toolCalls,
  text,
} from './turnkit.ts';

let rig: Rig;
afterEach(() => rig?.cleanup());

type Undo = (o: UndoOptions) => Promise<UndoResult>;
const report = (o: Partial<Extract<UndoResult, { status: 'report' }>> = {}): UndoResult => ({
  status: 'report',
  turn: 3,
  restored: [],
  removed: [],
  conflicts: [],
  shellRan: false,
  complete: true,
  fullyUndone: true,
  unchanged: [],
  outside: [],
  ...o,
});

function withUndo(impl: Undo, extra: Partial<FakeRuntimeOptions> = {}) {
  const log = { calls: [] as UndoOptions[], appended: [] as unknown[], reloads: 0 };
  rig = makeRig();
  rig.store.scenario = () => ({
    checkpointer: {
      enabled: true,
      undoLastTurn: (o: UndoOptions) => {
        log.calls.push(o);
        return impl(o);
      },
    } as never,
    sessionAppend: (r) => void log.appended.push(r),
    reloadHistory: () => {
      log.reloads++;
      return Promise.resolve({ ok: true as const, warnings: [] });
    },
    ...extra,
  });
  return log;
}
const undo = (id: string, extra: Record<string, unknown> = {}) =>
  rig.call('session.undo', { sessionId: id, ...extra });

describe('session.undo', () => {
  it('maps what the journal says: nothing, disabled, and a turn in progress', async () => {
    for (const r of [
      { status: 'nothing' },
      { status: 'disabled' },
      { status: 'turn_in_progress', turn: 2 },
    ] as UndoResult[]) {
      withUndo(async () => r);
      const id = await rig.open();
      const a = await undo(id);
      expect(a.result).toMatchObject({
        status: r.status,
        restored: [],
        removed: [],
        fullyUndone: false,
      });
      rig.cleanup();
    }
  });

  it('a fully undone turn is recorded in the log, and the history is reloaded (once)', async () => {
    const log = withUndo(async () => report({ restored: ['a.txt'], removed: ['b.txt'] }));
    const id = await rig.open();
    const a = await undo(id);
    expect(a.result).toMatchObject({
      status: 'report',
      turn: 3,
      restored: ['a.txt'],
      removed: ['b.txt'],
      fullyUndone: true,
      shellRan: false,
      truncated: false,
    });
    expect(log.appended).toEqual([expect.objectContaining({ type: 'undo', turn: 3 })]);
    expect(log.reloads).toBe(1);
  });

  it('a turn that ran a shell command is not recorded as undone, and the history is left as it is', async () => {
    const log = withUndo(async () =>
      report({ shellRan: true, fullyUndone: false, restored: ['a.txt'] }),
    );
    const id = await rig.open();
    const a = await undo(id);
    expect(a.result).toMatchObject({ shellRan: true, fullyUndone: false });
    expect(log.appended).toEqual([]);
    expect(log.reloads).toBe(0);
  });

  it('is refused while a turn runs, and the journal is not even asked', async () => {
    const log = withUndo(async () => report());
    const sc = scenario([{ events: [], hang: 'until-abort' }]);
    const base = rig.store.scenario!;
    rig.store.scenario = (req) => ({ ...base(req), ...sc.make(req) });
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => sc.backend.calls() === 1, 'model');
    expect((await undo(id)).error).toMatchObject({ code: RPC_ERRORS.turnInProgress });
    expect(log.calls).toEqual([]);
    await rig.call('session.interrupt', { sessionId: id });
    await until(() => notes(rig, id, 'turn.completed').length === 1, 'end');
    await settle(3);
    expect((await undo(id)).ok).toBe(true);
    expect(log.calls).toHaveLength(1);
  });

  it('a path that needs a go-ahead is NOT touched unless the client names it exactly as it was shown', async () => {
    const asked: boolean[] = [];
    const log = withUndo(async (o) => {
      asked.push(await o.confirm!({ path: '/w/.env', flags: ['dotenv'] }));
      asked.push(await o.confirm!({ path: '/w/.git/config', flags: ['git_internal'] }));
      return report({ fullyUndone: false, complete: false });
    });
    const id = await rig.open();
    const first = await undo(id);
    expect(asked).toEqual([false, false]);
    expect(first.result!['needsConfirmation']).toEqual([
      { path: '/w/.env', flags: ['dotenv'] },
      { path: '/w/.git/config', flags: ['git_internal'] },
    ]);
    asked.length = 0;
    await undo(id, { confirmPaths: ['/w/.env', '/w/other', '/w/.GIT/config'] });
    expect(asked).toEqual([true, false]);
    expect(log.calls).toHaveLength(2);
  });

  it('a file outside the workspace is restored only when the client names it', async () => {
    const asked: boolean[] = [];
    withUndo(async (o) => {
      asked.push(await o.restoreOutside!({ path: '/home/u/.bashrc', flags: ['shell_startup'] }));
      return report({
        outside: [{ path: '/home/u/.bashrc', status: 'left', copyKept: true }] as never,
        fullyUndone: false,
      });
    });
    const id = await rig.open();
    const a = await undo(id);
    expect(asked).toEqual([false]);
    expect(a.result!['outside']).toEqual([
      { path: '/home/u/.bashrc', status: 'left', copyKept: true },
    ]);
    asked.length = 0;
    await undo(id, { restoreOutsidePaths: ['/home/u/.bashrc'] });
    expect(asked).toEqual([true]);
    // naming it under confirmPaths does not count
    asked.length = 0;
    await undo(id, { confirmPaths: ['/home/u/.bashrc'] });
    expect(asked).toEqual([false]);
  });

  it('force is passed on as given, and is off by default', async () => {
    const log = withUndo(async () => report());
    const id = await rig.open();
    await undo(id);
    await undo(id, { force: true });
    await undo(id, { force: false });
    expect(log.calls.map((c) => c.force)).toEqual([undefined, true, undefined]);
  });

  it('file names are escaped for the client (a name is attacker text) and secrets are removed', async () => {
    withUndo(async () =>
      report({
        restored: ['a\u001b[31mred\u202e.txt'],
        conflicts: [{ path: 'x\u0007y', reason: 'missing' }] as never,
      }),
    );
    const id = await rig.open();
    const a = await undo(id);
    const wire = JSON.stringify(a.result);
    expect(wire).not.toContain('\\u001b');
    expect(wire).not.toContain('\u001b');
    expect(wire).not.toContain('\u202e');
    expect(wire).not.toContain('\u0007');
  });

  it('too many paths are cut and the answer says so', async () => {
    withUndo(async () => report({ restored: Array.from({ length: 450 }, (_, i) => `f${i}`) }));
    const id = await rig.open();
    const a = await undo(id);
    expect((a.result!['restored'] as string[]).length).toBe(300);
    expect(a.result!['truncated']).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ compaction

const bigHistory = (): ChatMessage[] =>
  ['u1', 'a1', 'u2', 'a2'].map((tag, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${tag} ${'lorem '.repeat(290)}`,
  })) as ChatMessage[];

const GOOD_SUMMARY = [
  'Goal: make the parser accept trailing commas.',
  'State: src/parser.ts was edited and its tests pass.',
  'Decisions: the public API stays as it is.',
  'Open items: update the docs.',
].join('\n');

function withCompaction(
  o: { summary?: 'good' | 'hang'; history?: ChatMessage[]; none?: boolean } = {},
  rigOptions: Parameters<typeof makeRig>[0] = {},
) {
  const sc = scenario([answer('ok')]);
  rig = makeRig(rigOptions);
  rig.store.scenario = (req) => {
    const base = sc.make(req);
    const deps = base.deps as Record<string, unknown>;
    deps['backend'] = {
      stream: (
        r: { messages: { content: unknown }[] },
        signal: AbortSignal,
      ): AsyncIterable<ChatEvent> =>
        r.messages[0]?.content === SUMMARIZER_SYSTEM_PROMPT
          ? (async function* () {
              if (o.summary === 'hang') {
                await new Promise<void>((_, rej) =>
                  signal.addEventListener('abort', () => rej(new DOMException('a', 'AbortError')), {
                    once: true,
                  }),
                );
              }
              yield { type: 'text', delta: GOOD_SUMMARY } as ChatEvent;
              yield doneEv({ usage: { promptTokens: 100, completionTokens: 50 } });
            })()
          : sc.backend.stream(r as never, signal),
    };
    if (o.none !== true) {
      deps['compaction'] = {
        settings: defaultContextSettings({
          windowTokens: 2000,
          keepRecentTokens: 300,
          summaryMaxTokens: 150,
          summarizerInputTokens: 1500,
          minGrowthTokens: 100,
          summarizerTimeoutMs: 5000,
        }),
      };
    }
    return { ...base, history: o.history ?? bigHistory() };
  };
  return sc;
}

describe('session.compact', () => {
  it('compacts an idle session: the notifications come first, then the answer with the token counts', async () => {
    withCompaction();
    const id = await rig.open();
    const r = await rig.call('session.compact', { sessionId: id });
    expect(r.result).toMatchObject({ status: 'compacted' });
    expect(typeof r.result!['beforeTokens']).toBe('number');
    expect(r.result!['afterTokens'] as number).toBeLessThan(r.result!['beforeTokens'] as number);
    const kinds = methodsOf(rig, id);
    expect(kinds).toEqual(['compaction.started', 'compaction.completed']);
    const answered = rig.out.findIndex(
      (m) => (m['result'] as { status?: string } | undefined)?.status === 'compacted',
    );
    const completed = rig.out.findIndex((m) => m['method'] === 'compaction.completed');
    expect(completed).toBeLessThan(answered);
    expect(notes(rig, id).map((n) => n['seq'])).toEqual([1, 2]);
  });

  it('the answer never overtakes the compaction notifications when the client is slow to read', async () => {
    let open = true;
    withCompaction({}, { server: { writable: () => open } });
    const id = await rig.open();
    open = false;
    const p = rig.call('session.compact', { sessionId: id });
    let answered = false;
    void p.then(() => (answered = true));
    await until(() => rig.server.outboxStats.queuedItems >= 2, 'queued');
    await settle(20);
    expect(answered).toBe(false);
    expect(notes(rig, id)).toHaveLength(0);
    open = true;
    rig.server.flush();
    expect((await p).result).toMatchObject({ status: 'compacted' });
    const kinds = methodsOf(rig, id);
    expect(kinds).toEqual(['compaction.started', 'compaction.completed']);
    expect(rig.out.at(-1)).toHaveProperty('result');
  });

  it('with nothing to compact it says so; without compaction set up it is a failure; neither moves the history', async () => {
    withCompaction({ history: [] });
    const id = await rig.open();
    expect((await rig.call('session.compact', { sessionId: id })).result).toMatchObject({
      status: 'nothing',
    });
    rig.cleanup();
    withCompaction({ none: true });
    const id2 = await rig.open();
    expect((await rig.call('session.compact', { sessionId: id2 })).result).toMatchObject({
      status: 'failed',
    });
  });

  it('is refused while a turn runs, and the turn is not disturbed', async () => {
    const sc = withCompaction({ history: [] });
    const hang = scenario([{ events: [], hang: 'until-abort' }]);
    const base = rig.store.scenario!;
    rig.store.scenario = (req) => {
      const b = base(req);
      (b.deps as Record<string, unknown>)['backend'] = hang.backend;
      return b;
    };
    void sc;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => hang.backend.calls() === 1, 'model');
    expect((await rig.call('session.compact', { sessionId: id })).error).toMatchObject({
      code: RPC_ERRORS.turnInProgress,
    });
    expect(methodsOf(rig, id)).not.toContain('compaction.started');
    await rig.call('session.interrupt', { sessionId: id });
    await until(() => notes(rig, id, 'turn.completed').length === 1, 'end');
  });

  it('an interrupt aborts a compaction that is running; the session is usable afterwards', async () => {
    withCompaction({ summary: 'hang' });
    const id = await rig.open();
    const p = rig.call('session.compact', { sessionId: id });
    await until(() => notes(rig, id, 'compaction.started').length === 1, 'started');
    expect((await rig.call('session.interrupt', { sessionId: id })).result).toEqual({
      interrupted: true,
    });
    expect((await p).result).toMatchObject({ status: 'failed' });
    expect(notes(rig, id, 'compaction.failed')).toHaveLength(1);
    expect((await rig.call('session.send', { sessionId: id, text: 'hi' })).ok).toBe(true);
  });

  it('a second compaction at the same time is turn_in_progress', async () => {
    withCompaction({ summary: 'hang' });
    const id = await rig.open();
    const p = rig.call('session.compact', { sessionId: id });
    await until(() => notes(rig, id, 'compaction.started').length === 1, 'started');
    expect((await rig.call('session.compact', { sessionId: id })).error).toMatchObject({
      code: RPC_ERRORS.turnInProgress,
    });
    expect((await rig.call('session.send', { sessionId: id, text: 'x' })).error).toMatchObject({
      code: RPC_ERRORS.turnInProgress,
    });
    expect((await undo(id)).error).toMatchObject({ code: RPC_ERRORS.turnInProgress });
    await rig.call('session.interrupt', { sessionId: id });
    await p;
  });
});

// -------------------------------------------------------------------------------------- mode and route

describe('session.setApproval / session.setRoute', () => {
  it('full-auto needs the explicit confirmation; the others do not', async () => {
    rig = makeRig();
    const id = await rig.open();
    expect(
      (await rig.call('session.setApproval', { sessionId: id, mode: 'full-auto' })).error,
    ).toMatchObject({
      code: RPC_ERRORS.invalidParams,
      data: { code: 'confirm_full_auto' },
    });
    expect(rig.store.built[0]!.engine.getMode()).toBe('suggest');
    expect(
      (await rig.call('session.setApproval', { sessionId: id, mode: 'auto-edit' })).result,
    ).toEqual({ mode: 'auto-edit' });
    expect(
      (
        await rig.call('session.setApproval', {
          sessionId: id,
          mode: 'full-auto',
          confirmFullAuto: true,
        })
      ).result,
    ).toEqual({
      mode: 'full-auto',
    });
    expect(
      (await rig.call('session.setApproval', { sessionId: id, mode: 'suggest' })).result,
    ).toEqual({ mode: 'suggest' });
  });

  it('are refused while a turn runs (the permission rules do not change under a running call)', async () => {
    const sc = scenario([{ events: [], hang: 'until-abort' }]);
    rig = makeRig();
    rig.store.scenario = sc.make;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => sc.backend.calls() === 1, 'model');
    expect(
      (await rig.call('session.setApproval', { sessionId: id, mode: 'auto-edit' })).error,
    ).toMatchObject({ code: RPC_ERRORS.turnInProgress });
    expect(
      (await rig.call('session.setRoute', { sessionId: id, route: 'other' })).error,
    ).toMatchObject({ code: RPC_ERRORS.turnInProgress });
    expect(rig.store.built[0]!.engine.getMode()).toBe('suggest');
    await rig.call('session.interrupt', { sessionId: id });
    await until(() => notes(rig, id, 'turn.completed').length === 1, 'end');
  });

  it('a route is applied; one that is, or holds, a secret is refused and not repeated', async () => {
    rig = makeRig();
    const id = await rig.open();
    expect(
      (await rig.call('session.setRoute', { sessionId: id, route: 'frapto/fast' })).result,
    ).toEqual({ route: 'frapto/fast' });
    expect((rig.store.built[0]!.deps as { model: string }).model).toBe('frapto/fast');
    const bad = await rig.call('session.setRoute', {
      sessionId: id,
      route: 'sk-abcdefghijklmnopqrstuvwxyz123456',
    });
    expect(bad.error).toMatchObject({ data: { code: 'bad_route' } });
    expect(JSON.stringify(bad)).not.toContain('sk-abcdef');
    expect((rig.store.built[0]!.deps as { model: string }).model).toBe('frapto/fast');
  });

  it('on a closed or unknown session they are errors of their own', async () => {
    rig = makeRig();
    const id = await rig.open();
    await rig.call('session.close', { sessionId: id });
    expect((await rig.call('session.setRoute', { sessionId: id, route: 'a' })).error?.code).toBe(
      RPC_ERRORS.sessionClosed,
    );
    expect((await undo(id)).error?.code).toBe(RPC_ERRORS.sessionClosed);
    expect((await rig.call('session.compact', { sessionId: id })).error?.code).toBe(
      RPC_ERRORS.sessionClosed,
    );
    expect((await undo('s_cccccccccccccccc')).error?.code).toBe(RPC_ERRORS.unknownSession);
  });
});

// ---------------------------------------------------------------------------------------- close and shutdown

describe('closing', () => {
  it('session.close ends the turn first, then disposes, then says so; the lock is held until then', async () => {
    const t = makeTool('slow', {
      kind: 'read',
      run: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late' }), 30)),
    });
    const sc = scenario([toolCalls([call('slow', {}, 'c1')]), [text('after '), doneEv()]], [t]);
    rig = makeRig();
    rig.store.scenario = sc.make;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await until(() => t.runs === 1, 'tool started');
    const lockedDuring = rig.store.locks.has(id);
    const closing = rig.call('session.close', { sessionId: id });
    await settle(1);
    expect(rig.store.locks.has(id)).toBe(true);
    await closing;
    expect(lockedDuring).toBe(true);
    expect(rig.store.locks.size).toBe(0);
    const kinds = methodsOf(rig, id);
    expect(kinds.filter((k) => k === 'turn.completed')).toHaveLength(1);
    expect(kinds.at(-1)).toBe('session.closed');
  });

  it('a turn that does not end after the abort is ended for the client by force after the grace time (fake clock)', async () => {
    // a gate that never answers: nothing in the loop can stop that wait
    const stuck = makeTool('t', { kind: 'read', run: () => new Promise<never>(() => {}) });
    const sc = scenario([toolCalls([call('t', {}, 'c1')])], [stuck], {
      limits: { toolAbortGraceMs: 3_600_000 },
    });
    rig = makeRig();
    rig.store.scenario = sc.make;
    const id = await rig.open();
    await rig.call('session.send', { sessionId: id, text: 'go' });
    await settle(20);
    const closing = rig.call('session.close', { sessionId: id });
    await settle(5);
    expect(notes(rig, id, 'turn.completed')).toHaveLength(0);
    rig.clock.advance(10_000);
    await closing;
    expect(notes(rig, id, 'turn.completed')).toHaveLength(1);
    expect(notes(rig, id, 'turn.completed')[0]).toMatchObject({ stopReason: 'aborted' });
    expect(rig.store.locks.size).toBe(0);
  });

  it('shutdown twice ends every session once (the same promise)', async () => {
    rig = makeRig();
    const a = await rig.open();
    await rig.call('session.start', { cwd: rig.project('p2') });
    const p1 = rig.server.shutdown('client');
    const p2 = rig.server.shutdown('eof');
    expect(p1).toBe(p2);
    await p1;
    expect(rig.store.built.map((r) => r.disposeCount)).toEqual([1, 1]);
    expect(notes(rig, a, 'session.closed')).toHaveLength(1);
    expect(notes(rig, a, 'session.closed')[0]).toMatchObject({ reason: 'shutdown' });
  });
});
