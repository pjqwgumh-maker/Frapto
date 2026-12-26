// SPDX-License-Identifier: Apache-2.0
//
// The first review of Task 13: a session that is closed and resumed is heard again; close never disposes a runtime
// under an undo or a compaction; an approval is always asked in a form the protocol carries (and never silently
// turned into the person's "no"); a response never overtakes the notifications queued before it; and the
// notifications are checked in production too.
import type { UndoResult } from '@frapto/agent-core';
import { MAX_ACTION_PATHS, RPC_ERRORS } from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SERVER_HANDLER_TIMEOUT_MS } from './server.ts';
import { deferred, makeRig, settle, until, type Rig } from './testkit.ts';
import {
  answer,
  approvalRequests,
  call,
  makeTool,
  methodsOf,
  notes,
  reply,
  scenario,
  toolCalls,
  type Scenario,
} from './turnkit.ts';

let rig: Rig;
afterEach(() => rig?.cleanup());

function rigWith(sc: Scenario, over: Parameters<typeof makeRig>[0] = {}): Rig {
  const r = makeRig(over);
  r.store.scenario = sc.make;
  return r;
}
const send = (id: string, text: string) => rig.call('session.send', { sessionId: id, text });
const completed = (id: string): number => notes(rig, id, 'turn.completed').length;
const finished = async (id: string, n = 1): Promise<void> => {
  await until(() => completed(id) >= n, 'turn.completed');
  await settle(3);
};
const report = (): UndoResult =>
  ({
    status: 'report',
    turn: 1,
    restored: ['a'],
    removed: [],
    conflicts: [],
    shellRan: false,
    complete: true,
    fullyUndone: true,
    unchanged: [],
    outside: [],
  }) as UndoResult;
/** Settles a promise into a flag, so a test can say "not yet". */
const flag = (p: Promise<unknown>): { done: boolean } => {
  const f = { done: false };
  void p.then(
    () => (f.done = true),
    () => (f.done = true),
  );
  return f;
};

// ------------------------------------------------------------------------------------------------------ C1
describe('close, then resume of the same session id', () => {
  it('is heard again: the whole turn reaches the client, seq counting from 1 again, and the old session.closed stayed last of the old one', async () => {
    const sc = scenario([answer('first'), answer('second')]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'one');
    await finished(id);
    expect((await rig.call('session.close', { sessionId: id })).ok).toBe(true);
    const oldCount = notes(rig, id).length;
    expect(methodsOf(rig, id).at(-1)).toBe('session.closed');

    const r = await rig.call('session.resume', { cwd: rig.workspace, sessionId: id });
    expect(r.ok).toBe(true);
    expect((await send(id, 'two')).ok).toBe(true);
    await finished(id);

    const fresh = notes(rig, id).slice(oldCount);
    expect(fresh.map((n) => n['method'])).toContain('turn.started');
    expect(fresh.map((n) => n['method']).at(-1)).toBe('turn.completed');
    expect(fresh.map((n) => n['seq'])).toEqual(fresh.map((_, i) => i + 1));
    // and it can be closed (and heard) again
    expect((await rig.call('session.close', { sessionId: id })).ok).toBe(true);
    expect(methodsOf(rig, id).at(-1)).toBe('session.closed');
    expect(notes(rig, id).at(-1)!['seq']).toBe(fresh.length + 1);
  });

  it('an approval of the resumed session is announced and withdrawn like any other (approval.cancelled is heard)', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario([toolCalls([call('write_file', {}, 'c1')]), answer('x')], [t]);
    rig = rigWith(sc);
    const id = await rig.open();
    await rig.call('session.close', { sessionId: id });
    await rig.call('session.resume', { cwd: rig.workspace, sessionId: id });
    await send(id, 'go');
    await until(() => approvalRequests(rig).length === 1, 'question');
    await rig.call('session.interrupt', { sessionId: id });
    await finished(id);
    const kinds = methodsOf(rig, id);
    expect(kinds).toContain('approval.cancelled');
    expect(kinds.filter((k) => k === 'turn.completed')).toHaveLength(1);
    expect(t.runs).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------ I2
describe('session.close while an undo is running', () => {
  function slowUndo() {
    const gate = deferred<void>();
    const seen = { disposedAtEnd: -1, appendedAfterDispose: false };
    rig = makeRig();
    rig.store.scenario = () => ({
      checkpointer: {
        enabled: true,
        undoLastTurn: async () => {
          await gate.promise;
          seen.disposedAtEnd = rig.store.built[0]!.disposeCount;
          return report();
        },
      } as never,
    });
    return { gate, seen };
  }

  it('waits for the undo: the runtime is not disposed under it, the lock is held, and the id cannot be resumed meanwhile', async () => {
    const { gate, seen } = slowUndo();
    const id = await rig.open();
    const u = rig.call('session.undo', { sessionId: id });
    await settle(5);
    const c = rig.call('session.close', { sessionId: id });
    const closed = flag(c);
    await settle(20);
    expect(closed.done).toBe(false);
    expect(rig.store.built[0]!.disposeCount).toBe(0);
    expect(rig.store.locks.has(id)).toBe(true);
    // a second runtime on the same journal and workspace is refused
    const again = await rig.call('session.resume', { cwd: rig.workspace, sessionId: id });
    expect(again.ok).toBe(false);
    expect(again.error?.data?.code).toBe('session_locked');
    // and nothing new starts on the session that is closing
    expect((await send(id, 'x')).error?.code).toBe(RPC_ERRORS.sessionClosed);

    gate.resolve();
    expect((await u).ok).toBe(true);
    expect((await c).ok).toBe(true);
    expect(seen.disposedAtEnd).toBe(0);
    expect(rig.store.built[0]!.disposeCount).toBe(1);
    expect(rig.store.locks.size).toBe(0);
    expect(methodsOf(rig, id).at(-1)).toBe('session.closed');
    // now the id is free
    expect((await rig.call('session.resume', { cwd: rig.workspace, sessionId: id })).ok).toBe(true);
  });

  it('an undo that does not end within the grace is not abandoned: close answers, but the lock stays until the undo is over', async () => {
    const { gate, seen } = slowUndo();
    const id = await rig.open();
    const u = rig.call('session.undo', { sessionId: id });
    await settle(5);
    const c = rig.call('session.close', { sessionId: id });
    await settle(10);
    rig.clock.advance(10_000);
    expect((await c).ok).toBe(true);
    expect(rig.store.built[0]!.disposeCount).toBe(0);
    expect(rig.store.locks.has(id)).toBe(true);
    const again = await rig.call('session.resume', { cwd: rig.workspace, sessionId: id });
    expect(again.error?.data?.code).toBe('session_locked');
    gate.resolve();
    await u;
    await settle(5);
    expect(seen.disposedAtEnd).toBe(0);
    expect(rig.store.built[0]!.disposeCount).toBe(1);
    expect(rig.store.locks.size).toBe(0);
    expect(rig.clock.timers).toBe(0);
    expect((await rig.call('session.resume', { cwd: rig.workspace, sessionId: id })).ok).toBe(true);
  });

  it('shutdown waits for the undo the same way, and then everything is disposed once', async () => {
    const { gate } = slowUndo();
    const id = await rig.open();
    const u = rig.call('session.undo', { sessionId: id });
    await settle(5);
    const s = rig.call('shutdown');
    const done = flag(s);
    await settle(20);
    expect(done.done).toBe(false);
    expect(rig.store.built[0]!.disposeCount).toBe(0);
    gate.resolve();
    await u;
    await s;
    expect(rig.store.built[0]!.disposeCount).toBe(1);
    expect(rig.store.locks.size).toBe(0);
    expect(id).toBeTruthy();
  });
});

describe('session.close while a compaction is running', () => {
  it('the compaction ends (aborted) and is heard before session.closed; the runtime is disposed once, after it', async () => {
    // a summarizer that hangs until it is aborted
    const { SUMMARIZER_SYSTEM_PROMPT, defaultContextSettings } = await import('@frapto/agent-core');
    const sc = scenario([answer('ok')]);
    rig = makeRig();
    rig.store.scenario = (req) => {
      const base = sc.make(req);
      const deps = base.deps as Record<string, unknown>;
      deps['backend'] = {
        stream: (r: { messages: { content: unknown }[] }, signal: AbortSignal) =>
          r.messages[0]?.content === SUMMARIZER_SYSTEM_PROMPT
            ? (async function* () {
                await new Promise<void>((_, rej) =>
                  signal.addEventListener('abort', () => rej(new DOMException('a', 'AbortError')), {
                    once: true,
                  }),
                );
              })()
            : sc.backend.stream(r as never, signal),
      };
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
      return {
        ...base,
        history: ['u1', 'a1', 'u2', 'a2'].map((tag, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `${tag} ${'lorem '.repeat(290)}`,
        })) as never,
      };
    };
    const id = await rig.open();
    const p = rig.call('session.compact', { sessionId: id });
    await until(() => notes(rig, id, 'compaction.started').length === 1, 'started');
    const c = await rig.call('session.close', { sessionId: id });
    expect(c.ok).toBe(true);
    await p;
    expect(rig.store.built[0]!.disposeCount).toBe(1);
    const kinds = methodsOf(rig, id);
    expect(kinds).toContain('compaction.failed');
    expect(kinds.indexOf('compaction.failed')).toBeLessThan(kinds.indexOf('session.closed'));
    expect(kinds.at(-1)).toBe('session.closed');
  });
});

// ------------------------------------------------------------------------------------------------------ I3
describe('an ask-level tool is always asked in a form the protocol carries', () => {
  async function asked(paths: string[], command: string, summary = 'run') {
    const t = makeTool('run_command', {
      kind: 'exec',
      describe: async () => ({ summary, paths: [...paths], command }),
    });
    const sc = scenario([toolCalls([call('run_command', {}, 'c1')]), answer('done')], [t]);
    rig = rigWith(sc);
    const id = await rig.open();
    await send(id, 'go');
    await until(() => approvalRequests(rig).length === 1 || completed(id) > 0, 'question');
    return { id, t, sc };
  }
  const params = () => approvalRequests(rig)[0]!['params'] as Record<string, unknown>;
  const summary = () =>
    params()['summary'] as { paths: string[]; command?: string; previewIncomplete?: boolean };

  it('51 paths: the person is asked (50 shown, marked incomplete) and approval runs the tool', async () => {
    const paths = Array.from({ length: MAX_ACTION_PATHS + 1 }, (_, i) => `f${i}.txt`);
    const { id, t } = await asked(paths, 'ls');
    expect(approvalRequests(rig)).toHaveLength(1);
    expect(summary().paths).toHaveLength(MAX_ACTION_PATHS);
    expect(summary().previewIncomplete).toBe(true);
    reply(rig, approvalRequests(rig)[0]!['id'], { decision: 'approve' });
    await finished(id);
    expect(t.runs).toBe(1);
    expect(rig.audits.map((a) => a['cause'])).toEqual(['person']);
  });

  it('a 1025-character path and a 64001-character command are asked too, with the cut visible', async () => {
    const { id, t } = await asked(['p'.repeat(1025)], 'x'.repeat(64_001));
    expect(approvalRequests(rig)).toHaveLength(1);
    expect(summary().paths[0]).toMatch(/truncated/);
    expect(summary().command).toMatch(/truncated/);
    expect(summary().previewIncomplete).toBe(true);
    reply(rig, approvalRequests(rig)[0]!['id'], { decision: 'reject' });
    await finished(id);
    expect(t.runs).toBe(0);
    expect(rig.audits.map((a) => a['cause'])).toEqual(['person']);
  });

  it('when a question cannot be asked at all, the model is NOT told that the user rejected it', async () => {
    // an approval id the protocol cannot carry makes the question impossible
    const t = makeTool('run_command', { kind: 'exec' });
    const sc = scenario([toolCalls([call('run_command', {}, 'c1')]), answer('done')], [t]);
    rig = rigWith(sc, { server: { newApprovalId: () => 'not a valid id' } });
    const id = await rig.open();
    await send(id, 'go');
    await finished(id);
    expect(approvalRequests(rig)).toHaveLength(0);
    expect(t.runs).toBe(0);
    const toolMsg = JSON.stringify(sc.backend.requests.at(-1)!.messages);
    expect(toolMsg).not.toMatch(/user rejected/i);
    expect(toolMsg).toMatch(/could not be asked/);
    expect(rig.audits.map((a) => a['cause'])).toEqual(['unavailable']);
  });
});

// ------------------------------------------------------------------------------------------------------ I4
describe('a response never overtakes the notifications queued before it', () => {
  const lastResponse = (): number => {
    for (let i = rig.out.length - 1; i >= 0; i--) if ('result' in rig.out[i]!) return i;
    return -1;
  };

  it('session.close: the answer comes after the last notification of the turn and after session.closed', async () => {
    let open = true;
    const sc = scenario([answer('one'), answer('two')]);
    rig = rigWith(sc, { server: { writable: () => open } });
    const id = await rig.open();
    await send(id, 'a');
    await finished(id);
    open = false;
    expect((await send(id, 'b')).ok).toBe(true);
    await until(() => rig.server.outboxStats.queuedItems > 0, 'queued');
    const c = rig.call('session.close', { sessionId: id });
    const f = flag(c);
    await settle(20);
    expect(f.done).toBe(false);
    expect(methodsOf(rig, id)).not.toContain('session.closed');
    open = true;
    rig.server.flush();
    expect((await c).ok).toBe(true);
    const kinds = methodsOf(rig, id);
    expect(kinds.at(-1)).toBe('session.closed');
    expect(lastResponse()).toBe(rig.out.length - 1);
    expect(kinds.filter((k) => k === 'turn.completed')).toHaveLength(2);
  });

  it('session.send: the answers wait for what an earlier turn of another session queued, and the new turn still starts after its answer', async () => {
    let open = true;
    const sc = scenario([answer('one')]);
    rig = rigWith(sc, { server: { writable: () => open } });
    const a = await rig.open();
    const b = (await rig.call('session.start', { cwd: rig.project('p2') })).result![
      'sessionId'
    ] as string;
    open = false;
    expect((await send(a, 'a')).ok).toBe(true);
    await until(() => rig.server.outboxStats.queuedItems > 0, 'queued');
    const pb = send(b, 'b');
    const f = flag(pb);
    await settle(20);
    expect(f.done).toBe(false);
    expect(notes(rig, b)).toHaveLength(0);
    open = true;
    rig.server.flush();
    const rb = await pb;
    expect(rb.result).toEqual({ turn: 1 });
    await finished(a);
    await finished(b);
    const lastIndex = (f: (m: Record<string, unknown>) => boolean): number => {
      for (let i = rig.out.length - 1; i >= 0; i--) if (f(rig.out[i]!)) return i;
      return -1;
    };
    const respB = lastIndex((m) => (m['result'] as { turn?: number } | undefined)?.turn === 1);
    const startedB = rig.out.findIndex(
      (m) =>
        m['method'] === 'turn.started' && (m['params'] as { sessionId: string }).sessionId === b,
    );
    const lastA = lastIndex(
      (m) => m['method'] !== undefined && (m['params'] as { sessionId?: string }).sessionId === a,
    );
    expect(lastA).toBeLessThan(respB);
    expect(respB).toBeLessThan(startedB);
  });

  it('a client that is not reading and never will: the pending answer is released by the cut-off (exit 5 path), not deadlocked', async () => {
    let open = true;
    const release = deferred<void>();
    const sc = scenario([
      answer('one'),
      (_req, signal) =>
        (async function* () {
          await release.promise;
          for (let i = 0; i < 400; i++) {
            if (signal.aborted) return;
            yield { type: 'text' as const, delta: `piece ${i} `.repeat(40) };
            if (i % 20 === 0) await new Promise((r) => setImmediate(r));
          }
          await new Promise<void>((_, rej) =>
            signal.addEventListener('abort', () => rej(new DOMException('a', 'AbortError')), {
              once: true,
            }),
          );
        })(),
    ]);
    rig = makeRig({
      server: { outbox: { maxQueueBytes: 20_000, maxDeltaBytes: 512 }, writable: () => open },
    });
    rig.store.scenario = (req) => sc.make(req);
    const a = await rig.open();
    const b = (await rig.call('session.start', { cwd: rig.project('p2') })).result![
      'sessionId'
    ] as string;
    await send(a, 'x');
    await finished(a);
    await send(b, 'flood');
    open = false; // from now on the client reads nothing
    const pending = rig.call('session.close', { sessionId: a });
    const f = flag(pending);
    await settle(10);
    // a is closed now, but its answer waits for session.closed to be handed over
    expect(f.done).toBe(false);
    release.resolve();
    await until(() => rig.overflow.length > 0, 'overflow');
    await settle(10);
    expect(rig.overflow).toEqual(['outbox_overflow']);
    expect(f.done).toBe(true);
    expect(rig.store.locks.size).toBe(0);
    expect(rig.server.outboxStats.queuedBytes).toBe(0);
  });

  it("a sink that never drains and no overflow: the peer's own handler timeout ends the wait", async () => {
    let open = true;
    const sc = scenario([answer('one')]);
    rig = rigWith(sc, { server: { writable: () => open } });
    const id = await rig.open();
    open = false;
    await send(id, 'a');
    await until(() => rig.server.outboxStats.queuedItems > 0, 'queued');
    const c = rig.call('session.close', { sessionId: id });
    const f = flag(c);
    await settle(10);
    expect(f.done).toBe(false);
    rig.clock.advance(SERVER_HANDLER_TIMEOUT_MS);
    await settle(10);
    expect(f.done).toBe(true);
    expect(rig.clock.timers).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------ I5
describe('an approval does not wait for ever behind an outbox that cannot drain', () => {
  it('the person has 600 s from when the question was queued: after that the call is rejected and the turn ends', async () => {
    let open = true;
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario([toolCalls([call('write_file', {}, 'c1')]), answer('x')], [t]);
    rig = rigWith(sc, { server: { writable: () => open } });
    const id = await rig.open();
    open = false;
    await send(id, 'go');
    await settle(15);
    expect(approvalRequests(rig)).toHaveLength(0);
    rig.clock.advance(600_000);
    await settle(30);
    expect(rig.audits.map((a) => a['cause'])).toEqual(['timeout']);
    expect(t.runs).toBe(0);
    open = true;
    rig.server.flush();
    await finished(id);
    expect(approvalRequests(rig)).toHaveLength(0);
    expect(notes(rig, id, 'approval.cancelled')).toHaveLength(0);
    expect(notes(rig, id, 'approval.resolved')[0]).toMatchObject({ decision: 'reject' });
    expect(completed(id)).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------- validation
describe('the notifications are checked in production, too (not only in tests)', () => {
  const turn = async (id: string) => {
    await send(id, 'go');
    await settle(40);
  };

  it('with the check on by default, every notification except message.delta is checked against the schema', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario([toolCalls([call('write_file', {}, 'c1')]), answer('done')], [t]);
    rig = rigWith(sc, { server: { checkNotifications: false } });
    const id = await rig.open();
    await send(id, 'go');
    await until(() => approvalRequests(rig).length === 1, 'question');
    reply(rig, approvalRequests(rig)[0]!['id'], { decision: 'approve' });
    await finished(id);
    const all = notes(rig, id);
    const nonDelta = all.filter((n) => n['method'] !== 'message.delta').length;
    expect(all.some((n) => n['method'] === 'message.delta')).toBe(true);
    expect(rig.server.outboxStats.invalid).toBe(0);
    expect(rig.server.outboxStats.checked).toBe(nonDelta);
  });

  it('a notification that fails the check is dropped, said (fixed words) and does not crash; seq has no gap', async () => {
    const sc = scenario([answer('one')]);
    rig = rigWith(sc, {
      server: {
        checkNotifications: false,
        notificationCheck: (m: string) => (m === 'message.completed' ? 'bad' : undefined),
      },
    });
    const id = await rig.open();
    await turn(id);
    const kinds = methodsOf(rig, id);
    expect(kinds).not.toContain('message.completed');
    expect(kinds).toContain('turn.completed');
    expect(notes(rig, id).map((n) => n['seq'])).toEqual(kinds.map((_, i) => i + 1));
    expect(rig.server.outboxStats.invalid).toBe(1);
    expect(rig.stderr.join('\n')).toMatch(/a notification .*not sent/);
    expect(rig.stderr.join('\n')).not.toMatch(/one/);
    expect(rig.overflow).toEqual([]);
  });

  it('message.delta is not checked in production (the hot path), and is when the development check is on', async () => {
    const onlyDelta = (m: string) => (m === 'message.delta' ? 'bad' : undefined);
    rig = rigWith(scenario([answer('one')]), {
      server: { checkNotifications: false, notificationCheck: onlyDelta },
    });
    let id = await rig.open();
    await turn(id);
    expect(methodsOf(rig, id)).toContain('message.delta');
    rig.cleanup();
    rig = rigWith(scenario([answer('one')]), {
      server: { checkNotifications: true, notificationCheck: onlyDelta },
    });
    id = await rig.open();
    await turn(id);
    expect(methodsOf(rig, id)).not.toContain('message.delta');
  });

  it('too many refused notifications end the connection like a client that stopped reading: every session ended, onFatal once', async () => {
    const sc = scenario([answer('one')]);
    rig = rigWith(sc, {
      server: { checkNotifications: false, notificationCheck: () => 'bad' },
    });
    const id = await rig.open();
    for (let i = 0; i < 6 && rig.overflow.length === 0; i++) {
      await send(id, `go ${i}`);
      await settle(30);
    }
    await until(() => rig.overflow.length > 0, 'fatal');
    await settle(10);
    expect(rig.overflow).toEqual(['invalid_notifications']);
    expect(rig.server.stats.sessions).toBe(0);
    expect(rig.store.locks.size).toBe(0);
    expect(rig.store.built.every((b) => b.disposeCount === 1)).toBe(true);
  });
});
