// SPDX-License-Identifier: Apache-2.0
//
// The fake app-server of the desktop test kit (apps/desktop/src/coding/testkit) against the REAL server, for the same
// requests: the SHAPE of every frame (its method, its members and the type of each value) must be the same, in the same
// order. The texts and ids differ (the fake says what its script says); the structure must not. If the real server
// changes and the fake does not, this test is what says so.
import {
  AppServerClient,
  createMemoryTransportPair,
  type ApprovalDecision,
  type SessionEvent,
  type Transport,
} from '@frapto/app-server-client';
import {
  FrameWriter,
  LineSplitter,
  MAX_JSON_DEPTH,
  MAX_LINE_BYTES_IN,
  MAX_LINE_BYTES_OUT,
  MAX_QUEUE_BYTES,
} from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeServer } from '../../../desktop/src/coding/testkit/fakeServer.ts';
import {
  meta,
  note,
  say,
  tool,
  turn,
  type ServerScript,
} from '../../../desktop/src/coding/testkit/script.ts';
import { makeRig, until, type Rig } from './testkit.ts';
import { answer, call, makeTool, scenario, toolCalls, type Scenario } from './turnkit.ts';

type Shape = string | Shape[] | { [k: string]: Shape };

/** What a value looks like, not what it says: types for scalars, the members of objects, the first item of an array. */
function shapeOf(v: unknown, skip: ReadonlySet<string> = new Set()): Shape {
  if (Array.isArray(v)) return 'array'; // what is in a list is the scenario's, not the protocol's
  if (v !== null && typeof v === 'object') {
    const out: { [k: string]: Shape } = {};
    for (const k of Object.keys(v).sort())
      if (!skip.has(k)) out[k] = shapeOf((v as Record<string, unknown>)[k], skip);
    return out;
  }
  return v === null ? 'null' : typeof v;
}

/**
 * Members the protocol leaves optional and the real server, in this rig, leaves out or empties (no MCP servers, no sandbox
 * line, no warnings); the fake's defaults are the document's examples, which show them. Not compared.
 */
const OPTIONAL_IN_REAL: ReadonlySet<string> = new Set([
  'path',
  'mcp',
  'sandbox',
  'warnings',
  'estimated',
]);

/** One entry per frame of the server: `method`, or `result:<request method>`; consecutive deltas are one. */
function trace(frames: Record<string, unknown>[], sent: Map<unknown, string>): unknown[] {
  const out: unknown[] = [];
  for (const f of frames) {
    const method =
      typeof f['method'] === 'string' ? f['method'] : `result:${sent.get(f['id']) ?? '?'}`;
    if (method === 'message.delta' && (out.at(-1) as { m?: string } | undefined)?.m === method)
      continue;
    const skip =
      method === 'relay.meta'
        ? new Set([...OPTIONAL_IN_REAL, 'attempts', 'route', 'target'])
        : OPTIONAL_IN_REAL;
    out.push({ m: method, shape: shapeOf(f['params'] ?? f['result'] ?? f['error'], skip) });
  }
  return out;
}

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.reverse()) c();
  cleanups = [];
});

function bridge(r: Rig, t: Transport, frames: Record<string, unknown>[]): void {
  const writer = new FrameWriter({
    sink: t,
    maxLineBytes: MAX_LINE_BYTES_OUT,
    maxQueueBytes: MAX_QUEUE_BYTES,
    onOverflow: () => undefined,
    onError: () => undefined,
  });
  const push = r.out.push.bind(r.out);
  r.out.push = (...fs: Record<string, unknown>[]): number => {
    for (const f of fs) {
      frames.push(f);
      writer.send(f);
    }
    return push(...fs);
  };
  const splitter = new LineSplitter({ maxLineBytes: MAX_LINE_BYTES_IN, maxDepth: MAX_JSON_DEPTH });
  t.onData((chunk) => {
    for (const ev of splitter.push(chunk)) r.peer.receive(ev);
  });
}

interface Drive {
  decide: 'approve' | 'reject' | 'hold';
  /** after the question is asked: interrupt the turn, or move the clock to the approval timeout, or nothing */
  then?: 'interrupt' | 'timeout';
}

async function drive(
  client: AppServerClient,
  cwd: string,
  d: Drive,
  asked: () => number,
  advance: (ms: number) => void,
): Promise<SessionEvent[]> {
  const session = await client.startSession({ cwd });
  const t = session.send('write it');
  const seen: SessionEvent[] = [];
  const all = (async () => {
    for await (const e of t.events) seen.push(e);
  })();
  if (d.then !== undefined) {
    await until(() => asked() === 1, 'the question');
    if (d.then === 'interrupt') await t.interrupt();
    else advance(600_000);
  }
  await t.completed;
  await all;
  return seen;
}

async function real(sc: Scenario, d: Drive): Promise<{ t: unknown[]; events: string[] }> {
  const r = makeRig();
  cleanups.push(() => r.cleanup());
  r.store.scenario = sc.make;
  const frames: Record<string, unknown>[] = [];
  const [c, s] = createMemoryTransportPair();
  bridge(r, s, frames);
  let asked = 0;
  const sent = new Map<unknown, string>();
  const origWrite = c.write.bind(c);
  c.write = (chunk: Uint8Array): boolean => {
    for (const l of new TextDecoder().decode(chunk).split('\n'))
      if (l.trim() !== '') {
        const m = JSON.parse(l) as { id?: unknown; method?: string };
        if (m.id !== undefined && m.method !== undefined) sent.set(m.id, m.method);
      }
    return origWrite(chunk);
  };
  const client = await AppServerClient.connect(c, {
    clientInfo: { name: 'crosscheck', version: '1' },
    onApprovalRequest: () => {
      asked++;
      return d.decide === 'hold'
        ? new Promise<ApprovalDecision>(() => undefined)
        : Promise.resolve(d.decide);
    },
    clock: r.clock,
  });
  cleanups.push(() => client.close());
  const events = await drive(
    client,
    r.workspace,
    d,
    () => asked,
    (ms) => r.clock.advance(ms),
  );
  return { t: trace(frames, sent), events: events.map((e) => e.method) };
}

/** A clock that moves only when told (what the fake's approval timeout and the client's timers read). */
class HandClock {
  now = 0;
  #n = 1;
  readonly #t = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#n++;
    this.#t.set(id, { at: this.now + ms, cb });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.#t.delete(h as number);
  }
  advance(ms: number): void {
    const end = this.now + ms;
    for (const [id, e] of [...this.#t].sort((a, b) => a[1].at - b[1].at))
      if (e.at <= end && this.#t.delete(id)) {
        this.now = e.at;
        e.cb();
      }
    this.now = end;
  }
}

async function fake(script: ServerScript, d: Drive): Promise<{ t: unknown[]; events: string[] }> {
  const clock = new HandClock();
  const f = createFakeServer(script, { clock });
  cleanups.push(() => expect(f.violations).toEqual([]));
  let asked = 0;
  const client = await AppServerClient.connect(f.transport, {
    clientInfo: { name: 'crosscheck', version: '1' },
    onApprovalRequest: () => {
      asked++;
      return d.decide === 'hold'
        ? new Promise<ApprovalDecision>(() => undefined)
        : Promise.resolve(d.decide);
    },
    clock,
  });
  cleanups.push(() => client.close());
  const events = await drive(
    client,
    '/home/user/project',
    d,
    () => asked,
    (ms) => clock.advance(ms),
  );
  const sent = new Map<unknown, string>();
  for (const c of f.calls)
    if (c.id !== undefined && c.method !== undefined) sent.set(c.id, c.method);
  return {
    t: trace(
      f.lines.map((l) => JSON.parse(l) as Record<string, unknown>),
      sent,
    ),
    events: events.map((e) => e.method),
  };
}

/** Order first (a readable diff), then every shape. */
function expectSame(got: unknown[], want: unknown[]): void {
  const m = (t: unknown[]): string[] => t.map((x) => (x as { m: string }).m);
  expect(m(got)).toEqual(m(want));
  expect(got).toEqual(want);
}

const ASK = { reason: 'x', canRemember: true, hazards: 0, nonAscii: 0 };

describe('the fake against the real server: same frames, same order', () => {
  it('a streamed answer', async () => {
    const a = await real(scenario([answer('hello there')]), { decide: 'reject' });
    const b = await fake({ turns: [turn(meta(), say('hello there'))] }, { decide: 'reject' });
    expectSame(b.t, a.t);
    expect(b.events).toEqual(a.events);
  });

  for (const decide of ['approve', 'reject'] as const)
    it(`a write that asks, answered ${decide}`, async () => {
      const t = makeTool('write_file', { kind: 'write' });
      const sc = scenario(
        [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
        [t],
      );
      const a = await real(sc, { decide });
      const b = await fake(
        {
          turns: [
            turn(
              tool({
                id: 'call_1',
                name: 'write_file',
                summary: { summary: 'x', paths: ['a.txt'] },
                ask: ASK,
                result: { preview: 'ok' },
              }),
              meta(),
              say('done'),
            ),
          ],
        },
        { decide },
      );
      expectSame(b.t, a.t);
      expect(b.events).toEqual(a.events);
    });

  it('an interrupt while the question is open', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario(
      [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
      [t],
    );
    const a = await real(sc, { decide: 'hold', then: 'interrupt' });
    const b = await fake(
      {
        turns: [
          turn(
            tool({
              id: 'call_1',
              name: 'write_file',
              summary: { summary: 'x', paths: ['a.txt'] },
              ask: ASK,
              result: { preview: 'ok' },
            }),
          ),
        ],
      },
      { decide: 'hold', then: 'interrupt' },
    );
    expectSame(b.t, a.t);
    expect(b.events).toEqual(a.events);
  });

  it('a question nobody answers, when its time is up', async () => {
    const t = makeTool('write_file', { kind: 'write' });
    const sc = scenario(
      [toolCalls([call('write_file', { path: 'a.txt' }, 'call_1')]), answer('done')],
      [t],
    );
    const a = await real(sc, { decide: 'hold', then: 'timeout' });
    const b = await fake(
      {
        turns: [
          turn(
            tool({
              id: 'call_1',
              name: 'write_file',
              summary: { summary: 'x', paths: ['a.txt'] },
              ask: ASK,
              result: { preview: 'ok' },
            }),
            meta(),
            say('done'),
          ),
        ],
      },
      { decide: 'hold', then: 'timeout' },
    );
    expectSame(b.t, a.t);
    expect(b.events).toEqual(a.events);
  });

  it('knows a note() when it sees one (the import is live)', () => {
    expect(note('turn.started').do).toBe('note');
  });
});
