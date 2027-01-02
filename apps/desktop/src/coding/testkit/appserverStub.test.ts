// SPDX-License-Identifier: Apache-2.0
//
// The e2e stub of the app-server (e2e/support/appserverStub.ts): the fake behind the stand-in of `appserver_*`, with the
// framing of the Rust side. No timer: microtask turns only.
import { MAX_LINE_BYTES_OUT } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { attachFakeServer, spawnFakeServerProcess } from '../../../e2e/support/appserverStub';
import type { AppServerEvent, AppServerStandIn } from '../../../e2e/support/shell';
import { EXAMPLE_PARAMS, EXAMPLE_RESULTS } from './examples';
import { raw, scenarios, turn, crash, say } from './script';

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 50_000; i++) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error(`never became true: ${what}`);
}

function standIn(): AppServerStandIn & {
  events: AppServerEvent[];
  ended: [string, number | undefined][];
} {
  const s = {
    running: true,
    written: [] as string[],
    onLine: undefined as ((l: string) => void) | undefined,
    failStart: undefined,
    starts: 1,
    stops: 0,
    events: [] as AppServerEvent[],
    ended: [] as [string, number | undefined][],
    emit(ev: AppServerEvent) {
      s.events.push(ev);
    },
    end(reason: 'exited' | 'signal', code?: number) {
      s.running = false;
      s.ended.push([reason, code]);
    },
  };
  return s;
}

const line = (id: number, method: string, params: unknown): string =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params });

describe('the e2e app-server stub', () => {
  it("answers the page's lines as events, one per line, with the protocol's example result", async () => {
    const s = standIn();
    const { dispose } = attachFakeServer(s, {});
    s.onLine?.(line(1, 'initialize', EXAMPLE_PARAMS.initialize));
    await until(() => s.events.length === 1, 'the answer');
    const ev = s.events[0];
    expect(ev?.kind).toBe('line');
    expect(JSON.parse((ev as { text: string }).text)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: EXAMPLE_RESULTS.initialize,
    });
    dispose();
    expect(s.onLine).toBeUndefined();
  });

  it('an oversize line is reported as invalid too_large, and a line of bad UTF-8 as invalid utf8, as Rust does', async () => {
    const child = spawnFakeServerProcess({
      turns: [turn(raw('x'.repeat(MAX_LINE_BYTES_OUT + 1)), say('ok'))],
    });
    const events: AppServerEvent[] = [];
    child.onEvent((e) => events.push(e));
    child.write(line(1, 'initialize', EXAMPLE_PARAMS.initialize));
    await until(() => events.length === 1, 'initialize answered');
    child.write(line(2, 'session.start', EXAMPLE_PARAMS['session.start']));
    await until(() => events.length === 2, 'start answered');
    child.write(
      line(3, 'session.send', {
        sessionId: EXAMPLE_RESULTS['session.start'].sessionId,
        text: 'go',
      }),
    );
    await until(() => events.some((e) => e.kind === 'invalid'), 'the invalid line');
    expect(events.filter((e) => e.kind === 'invalid')).toEqual([
      { kind: 'invalid', reason: 'too_large' },
    ]);
    await until(
      () => events.some((e) => e.kind === 'line' && e.text.includes('"ok"')),
      'the turn went on',
    );
    child.fake.emitRaw(new Uint8Array([0xff, 0xfe, 0xfd]));
    await until(
      () => events.some((e) => e.kind === 'invalid' && e.reason === 'utf8'),
      'the utf8 line',
    );
    child.kill();
    expect(child.fake.violations).toEqual([]);
  });

  it('a crash is a close event with the exit code, and the stand-in ends (the page sees the process gone)', async () => {
    const s = standIn();
    attachFakeServer(s, { turns: [turn(say('a'), crash(9))] });
    s.onLine?.(line(1, 'initialize', EXAMPLE_PARAMS.initialize));
    await until(() => s.events.length === 1, 'initialize answered');
    s.onLine?.(line(2, 'session.start', EXAMPLE_PARAMS['session.start']));
    await until(() => s.events.length === 2, 'start answered');
    s.onLine?.(
      line(3, 'session.send', {
        sessionId: EXAMPLE_RESULTS['session.start'].sessionId,
        text: 'go',
      }),
    );
    await until(() => s.ended.length === 1, 'the end');
    expect(s.ended).toEqual([['exited', 9]]);
    expect(s.running).toBe(false);
  });

  it('kill is end of input: a close event, no exit code', async () => {
    const child = spawnFakeServerProcess(scenarios.streaming());
    const events: AppServerEvent[] = [];
    child.onEvent((e) => events.push(e));
    child.kill();
    await until(() => events.length > 0, 'the close');
    expect(events).toEqual([{ kind: 'close', reason: 'stopped' }]);
  });
});
