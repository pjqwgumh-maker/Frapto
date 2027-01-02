// SPDX-License-Identifier: Apache-2.0
// The Tauri Transport: what it does with the child's lines (untrusted data), how it writes (one at a time, in
// order, refusing what is not exactly one frame), and how it ends. The Tauri Channel and `invoke` are stand-ins
// (the shell has never run here); the AppServerClient on top of them is the real one.
import { MAX_LINE_BYTES_IN, MAX_LINE_BYTES_OUT } from '@frapto/app-server-protocol';
import { describe, expect, it } from 'vitest';
import { connectAppServer } from './appserver';
import { CodingError, isOutcomeUnknown, sameRealCwd } from './errors';
import { createTauriTransport, type TauriTransport } from './tauriTransport';

interface Call {
  cmd: string;
  args: unknown;
}
type Handler = (args: unknown) => unknown;

const enc = new TextEncoder();
const dec = new TextDecoder();
/** Lets every promise chain that is already resolvable run (microtasks only: no timer, no wall clock). */
const tick = async (n = 40): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

class FakeChannel {
  onmessage: (m: unknown) => void = () => {};
}

function rig(handlers: Record<string, Handler> = {}) {
  const calls: Call[] = [];
  let channel: FakeChannel | undefined;
  const invoke = async (cmd: string, args: unknown): Promise<unknown> => {
    calls.push({ cmd, args });
    if (cmd === 'appserver_start') channel = (args as { onEvent: FakeChannel }).onEvent;
    const h = handlers[cmd];
    if (h !== undefined) return h(args);
    if (cmd === 'appserver_stop') return { exited: true, orphans: 'not_needed' };
    return null;
  };
  class Ch extends FakeChannel {}
  return {
    calls,
    deps: { invoke, Channel: Ch },
    emit: (m: unknown) => channel?.onmessage(m),
    count: (cmd: string) => calls.filter((c) => c.cmd === cmd).length,
    writes: () => calls.filter((c) => c.cmd === 'appserver_write').map((c) => c.args),
  };
}

function attach(t: TauriTransport) {
  const data: string[] = [];
  const closes: { reason: string; code?: number }[] = [];
  t.onData((c) => data.push(dec.decode(c)));
  t.onClose((i) => closes.push(i));
  return { data, closes };
}

const line = (text: string) => ({ kind: 'line', text });

describe("createTauriTransport: the child's lines", () => {
  it('starts the child once, with only the channel', async () => {
    const r = rig();
    await createTauriTransport(r.deps);
    expect(r.count('appserver_start')).toBe(1);
    const a = r.calls[0]?.args as Record<string, unknown>;
    expect(Object.keys(a)).toEqual(['onEvent']);
    expect(a['onEvent']).toBeInstanceOf(FakeChannel);
  });

  it('delivers a line as UTF-8 bytes plus one newline, in order', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    r.emit(line('{"a":1}'));
    r.emit(line('{"b":"日本語"}'));
    r.emit(line('{"c":3}'));
    expect(got.data).toEqual(['{"a":1}\n', '{"b":"日本語"}\n', '{"c":3}\n']);
  });

  it('keeps lines that come before onData is registered, in order', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    r.emit(line('{"n":1}'));
    r.emit(line('{"n":2}'));
    const got = attach(t);
    expect(got.data).toEqual([]);
    await tick();
    r.emit(line('{"n":3}'));
    expect(got.data).toEqual(['{"n":1}\n', '{"n":2}\n', '{"n":3}\n']);
  });

  it('a line that arrives right after onData is attached queues behind the kept lines', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    r.emit(line('{"n":1}'));
    r.emit(line('{"n":2}'));
    const got = attach(t);
    r.emit(line('{"n":3}')); // before the kept lines were handed over
    r.emit(line('{"n":4}'));
    await tick();
    expect(got.data).toEqual(['{"n":1}\n', '{"n":2}\n', '{"n":3}\n', '{"n":4}\n']);
  });

  it('the end waits for the last kept line, even when onClose is registered first', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const closes: unknown[] = [];
    t.onClose((i) => closes.push(i));
    r.emit(line('{"n":1}'));
    r.emit({ kind: 'close', reason: 'exited', code: 2 });
    await tick();
    expect(closes).toEqual([]); // the line has no reader yet
    const data: string[] = [];
    t.onData((c) => data.push(dec.decode(c)));
    await tick();
    expect(data).toEqual(['{"n":1}\n']);
    expect(closes).toEqual([{ reason: 'exit', code: 2 }]);
  });

  it('a stderr report with a bad number is ignored, not counted', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    attach(t);
    for (const bytes of [-5, 1.5, NaN, Infinity, '7', undefined, null]) {
      r.emit({ kind: 'stderr', bytes });
    }
    expect(t.stats().stderrBytes).toBe(0);
    expect(t.stats().stderrEvents).toBe(0);
    expect(t.stats().unknownEvents).toBe(7);
  });

  it('never delivers invalid and stderr events; only counts them', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    r.emit({ kind: 'invalid', reason: 'utf8' });
    r.emit({ kind: 'stderr', bytes: 120 });
    r.emit({ kind: 'stderr', bytes: 30, text: 'sk-SECRET-LEAK' });
    expect(got.data).toEqual([]);
    const s = t.stats();
    expect(s.stderrBytes).toBe(150);
    expect(s.rejectedLines).toBe(1);
    expect(JSON.stringify(s)).not.toContain('SECRET');
  });

  it('skips empty lines without counting them as errors', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    r.emit(line(''));
    expect(got.data).toEqual([]);
    expect(t.stats().rejectedLines).toBe(0);
  });

  const hostile: [string, unknown][] = [
    ['an embedded NUL', line('{"a":"x\u0000y"}')],
    ['a leading BOM', line('\uFEFF{"a":1}')],
    ['an embedded LF', line('{"a":1}\n{"b":2}')],
    ['an embedded CR', line('{"a":1}\r{"b":2}')],
    ['a lone surrogate', line('{"a":"\uD800"}')],
    ['a non-string text', { kind: 'line', text: 5 }],
    ['a missing text', { kind: 'line' }],
    ['one byte over the output limit', line('x'.repeat(MAX_LINE_BYTES_OUT + 1))],
  ];
  for (const [name, ev] of hostile) {
    it(`rejects ${name}: not delivered, counted, stream goes on`, async () => {
      const r = rig();
      const t = await createTauriTransport(r.deps);
      const got = attach(t);
      r.emit(ev);
      r.emit(line('{"ok":true}'));
      expect(got.data).toEqual(['{"ok":true}\n']);
      expect(t.stats().rejectedLines).toBeGreaterThanOrEqual(1);
      expect(got.closes).toEqual([]);
    });
  }

  it('ignores events of an unknown kind or shape without counting them as bad lines', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    for (const ev of [
      { kind: 'exec', text: '{}' },
      { text: '{}' },
      'line',
      null,
      [line('{}')],
      7,
    ]) {
      r.emit(ev);
    }
    r.emit(line('{"ok":true}'));
    expect(got.data).toEqual(['{"ok":true}\n']);
    expect(t.stats().unknownEvents).toBe(6);
    expect(t.stats().rejectedLines).toBe(0);
  });

  it('counts the size limit in bytes, not characters (multi-byte text over the limit)', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    // 1.5 million characters of 3 bytes = 4.5 MB > 4 MiB
    r.emit(line('あ'.repeat(1_500_000)));
    expect(got.data).toEqual([]);
    expect(t.stats().rejectedLines).toBe(1);
  });

  it('accepts a line of exactly the output limit', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    r.emit(line('x'.repeat(MAX_LINE_BYTES_OUT)));
    expect(got.data.length).toBe(1);
  });

  it('survives an event whose properties throw', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    const evil = new Proxy(
      {},
      {
        get() {
          throw new Error('SECRET getter');
        },
        getOwnPropertyDescriptor() {
          throw new Error('SECRET descriptor');
        },
      },
    );
    expect(() => r.emit(evil)).not.toThrow();
    const getter = {
      get kind() {
        throw new Error('SECRET');
      },
    };
    expect(() => r.emit(getter)).not.toThrow();
    r.emit(line('{"ok":1}'));
    expect(got.data).toEqual(['{"ok":1}\n']);
  });

  it('ends the connection after 50 rejected lines in a row; a good line resets the count', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    for (let i = 0; i < 49; i++) r.emit({ kind: 'invalid', reason: 'utf8' });
    r.emit(line('{"ok":1}'));
    for (let i = 0; i < 49; i++) r.emit({ kind: 'invalid', reason: 'too_large' });
    await tick();
    expect(got.closes).toEqual([]);
    r.emit({ kind: 'invalid', reason: 'utf8' });
    r.emit({ kind: 'invalid', reason: 'utf8' });
    await tick();
    expect(got.closes).toEqual([{ reason: 'error' }]);
    expect(r.count('appserver_stop')).toBe(1);
    r.emit(line('{"late":1}'));
    expect(got.data).toEqual(['{"ok":1}\n']);
  });

  it('refuses to buffer more than 16 MiB for a reader that is not there', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const chunk = line('x'.repeat(4_000_000));
    for (let i = 0; i < 5; i++) r.emit(chunk);
    const got = attach(t);
    await tick();
    expect(got.closes).toEqual([{ reason: 'error' }]);
    expect(r.count('appserver_stop')).toBe(1);
  });
});

describe('createTauriTransport: closing', () => {
  it('maps close events to the transport reasons, once, after the last line', async () => {
    const table: [unknown, { reason: string; code?: number }][] = [
      [
        { kind: 'close', reason: 'exited', code: 3 },
        { reason: 'exit', code: 3 },
      ],
      [{ kind: 'close', reason: 'exited' }, { reason: 'exit' }],
      [{ kind: 'close', reason: 'signal' }, { reason: 'exit' }],
      [{ kind: 'close', reason: 'stopped' }, { reason: 'eof' }],
      [{ kind: 'close', reason: 'exited', code: 1.5 }, { reason: 'exit' }],
      [{ kind: 'close', reason: 'exited', code: '7' }, { reason: 'exit' }],
      [{ kind: 'close', reason: 'weird' }, { reason: 'error' }],
      [{ kind: 'close' }, { reason: 'error' }],
    ];
    for (const [ev, want] of table) {
      const r = rig();
      const t = await createTauriTransport(r.deps);
      const got = attach(t);
      r.emit(line('{"last":1}'));
      r.emit(ev);
      r.emit(ev);
      r.emit(line('{"after":1}'));
      await tick();
      expect(got.data).toEqual(['{"last":1}\n']);
      expect(got.closes).toEqual([want]);
    }
  });

  it('delivers a close that happened before onClose was registered', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    r.emit(line('{"x":1}'));
    r.emit({ kind: 'close', reason: 'exited', code: 0 });
    const got = attach(t);
    await tick();
    expect(got.data).toEqual(['{"x":1}\n']);
    expect(got.closes).toEqual([{ reason: 'exit', code: 0 }]);
  });

  it('close() stops the child exactly once and reports eof once', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    t.close();
    t.close();
    await tick();
    expect(r.count('appserver_stop')).toBe(1);
    expect(got.closes).toEqual([{ reason: 'eof' }]);
  });

  it('a failing appserver_stop is swallowed (close never throws)', async () => {
    const r = rig({
      appserver_stop: () => {
        throw 'SECRET stop failure';
      },
    });
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    expect(() => t.close()).not.toThrow();
    await tick();
    expect(got.closes).toEqual([{ reason: 'eof' }]);
    expect(JSON.stringify(t.stats())).not.toContain('SECRET');
  });

  it('after close, writes are dropped without invoking and lines are ignored', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    t.close();
    expect(t.write(enc.encode('{"a":1}\n'))).toBe(true);
    r.emit(line('{"late":1}'));
    await tick();
    expect(r.count('appserver_write')).toBe(0);
    expect(got.data).toEqual([]);
  });
});

describe('createTauriTransport: writing', () => {
  it('writes one line, without its newline, as { line }', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps);
    attach(t);
    expect(t.write(enc.encode('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'))).toBe(true);
    await tick();
    expect(r.writes()).toEqual([{ line: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }]);
  });

  it('writes one at a time, in order, even when the shell is slow', async () => {
    const gates = [deferred(), deferred(), deferred()];
    let n = 0;
    const r = rig({ appserver_write: () => gates[n++]?.promise });
    const t = await createTauriTransport(r.deps);
    attach(t);
    t.write(enc.encode('{"n":1}\n'));
    t.write(enc.encode('{"n":2}\n'));
    t.write(enc.encode('{"n":3}\n'));
    await tick();
    expect(r.writes()).toEqual([{ line: '{"n":1}' }]);
    gates[0]?.resolve();
    await tick();
    expect(r.writes()).toEqual([{ line: '{"n":1}' }, { line: '{"n":2}' }]);
    gates[1]?.resolve();
    gates[2]?.resolve();
    await tick();
    expect(r.writes().map((w) => (w as { line: string }).line)).toEqual([
      '{"n":1}',
      '{"n":2}',
      '{"n":3}',
    ]);
  });

  it('says "full" at the high-water mark and calls onDrain once when the queue is empty', async () => {
    const gates = [deferred(), deferred()];
    let n = 0;
    const r = rig({ appserver_write: () => gates[n++]?.promise });
    const t = await createTauriTransport(r.deps, { writeHighWaterBytes: 16 });
    attach(t);
    let drains = 0;
    t.onDrain(() => drains++);
    expect(t.write(enc.encode('{"n":1}\n'))).toBe(true); // 7 bytes queued
    expect(t.write(enc.encode('{"n":2}\n'))).toBe(false); // 14... and the next pushes over
    expect(t.write(enc.encode('{"n":3}\n'))).toBe(false);
    gates[0]?.resolve();
    await tick();
    expect(drains).toBe(0);
    gates[1]?.resolve();
    n = 2;
    await tick();
    await tick();
    expect(drains).toBe(1);
  });

  const refused: [string, () => Uint8Array][] = [
    ['an embedded newline', () => enc.encode('{"a":1}\n{"b":2}\n')],
    ['a missing final newline', () => enc.encode('{"a":1}')],
    ['a CR', () => enc.encode('{"a":1}\r\n')],
    ['two newlines', () => enc.encode('{"a":1}\n\n')],
    ['only a newline', () => enc.encode('\n')],
    ['an empty chunk', () => new Uint8Array(0)],
    ['invalid UTF-8', () => Uint8Array.from([0x7b, 0xff, 0x7d, 0x0a])],
    ['a NUL byte', () => enc.encode('{"a":"\u0000"}\n')],
    ['a leading BOM', () => enc.encode('\uFEFF{"a":1}\n')],
    ['a line over the input limit', () => enc.encode(`${'x'.repeat(MAX_LINE_BYTES_IN + 1)}\n`)],
    ['a non-array-buffer value', () => 'text' as unknown as Uint8Array],
  ];
  for (const [name, make] of refused) {
    it(`refuses ${name}: no appserver_write, returns false, ends the connection`, async () => {
      const r = rig();
      const t = await createTauriTransport(r.deps);
      const got = attach(t);
      expect(t.write(make())).toBe(false);
      await tick();
      expect(r.count('appserver_write')).toBe(0);
      expect(got.closes).toEqual([{ reason: 'error' }]);
      expect(r.count('appserver_stop')).toBe(1);
    });
  }

  it('accepts a line of exactly the input limit', async () => {
    const r = rig();
    const t = await createTauriTransport(r.deps, { writeHighWaterBytes: 8_000_000 });
    attach(t);
    expect(t.write(enc.encode(`${'x'.repeat(MAX_LINE_BYTES_IN)}\n`))).toBe(true);
    await tick();
    expect(r.count('appserver_write')).toBe(1);
  });

  it('a failed write ends the connection with a fixed code and keeps none of the error text', async () => {
    const r = rig({
      appserver_write: () => {
        throw new Error('SECRET token sk-abc in /home/me/project');
      },
    });
    const t = await createTauriTransport(r.deps);
    const got = attach(t);
    t.write(enc.encode('{"n":1}\n'));
    t.write(enc.encode('{"n":2}\n'));
    await tick();
    expect(got.closes).toEqual([{ reason: 'error' }]);
    expect(r.count('appserver_write')).toBe(1); // the queue is dropped, never retried
    expect(r.count('appserver_stop')).toBe(1);
    const s = t.stats();
    expect(s.lastError).toBe('unavailable');
    expect(JSON.stringify(s)).not.toMatch(/SECRET|sk-abc|home/);
  });

  it('maps the shell codes of a failed write to fixed codes', async () => {
    const table: [unknown, string][] = [
      ['not_running', 'closed'],
      ['refused', 'refused'],
      ['invalid', 'refused'],
      ['too_large', 'refused'],
      ['io', 'unavailable'],
      ['something else', 'unavailable'],
      [{ code: 'refused' }, 'unavailable'],
      [undefined, 'unavailable'],
    ];
    for (const [rejection, want] of table) {
      const r = rig({
        appserver_write: () => {
          throw rejection;
        },
      });
      const t = await createTauriTransport(r.deps);
      attach(t);
      t.write(enc.encode('{"n":1}\n'));
      await tick();
      expect(t.stats().lastError).toBe(want);
    }
  });
});

describe('createTauriTransport: starting', () => {
  it('maps the start failures to fixed CodingError codes and keeps no text', async () => {
    const table: [unknown, string][] = [
      ['not_found', 'node_missing'],
      ['already_running', 'start_failed'],
      ['io', 'start_failed'],
      ['refused', 'refused'],
      ['anything', 'start_failed'],
      [new Error('SECRET /usr/bin/node path'), 'start_failed'],
      [null, 'start_failed'],
    ];
    for (const [rejection, code] of table) {
      const r = rig({
        appserver_start: () => {
          throw rejection;
        },
      });
      const e = await createTauriTransport(r.deps).then(
        () => undefined,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(CodingError);
      expect((e as CodingError).code).toBe(code);
      const everything =
        JSON.stringify(Object.getOwnPropertyNames(e)) + String(e) + (e as Error).message;
      expect(everything).not.toMatch(/SECRET|usr/);
      expect(Object.getOwnPropertyNames(e).sort()).toEqual(
        ['code', 'message', 'name', 'stack'].sort(),
      );
      expect((e as Error).cause).toBeUndefined();
    }
  });

  it('a start that fails leaves the channel inert', async () => {
    const r = rig({
      appserver_start: () => {
        throw 'not_found';
      },
    });
    await createTauriTransport(r.deps).catch(() => undefined);
    expect(() => r.emit(line('{}'))).not.toThrow();
  });
});

// ---- the real AppServerClient over the stand-in shell ----

const INIT_RESULT = {
  protocolVersion: 1,
  serverInfo: { name: 'frapto', version: '9.9.9' },
  capabilities: {
    compaction: true,
    undo: true,
    approvalModes: ['suggest', 'auto-edit', 'full-auto'],
    toolOutputDelta: false,
    attachments: false,
  },
  limits: {
    maxLineBytes: 1_048_576,
    maxSessions: 8,
    approvalTimeoutMs: 600_000,
    maxSendTextBytes: 524_288,
  },
};

function scripted(opts: { beforeInit?: string[] } = {}) {
  let emit: (m: unknown) => void = () => {};
  const r = rig({
    appserver_write: (args) => {
      const f = JSON.parse((args as { line: string }).line) as {
        id?: number;
        method?: string;
      };
      if (f.method === 'initialize') {
        queueMicrotask(() => {
          for (const l of opts.beforeInit ?? []) emit(line(l));
          emit(line(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: INIT_RESULT })));
        });
      }
      return null;
    },
  });
  emit = r.emit;
  return r;
}

describe('connectAppServer', () => {
  const approve = () => Promise.resolve('reject' as const);
  const info = { name: 'frapto-desktop', version: '0.0.0' };

  it('requires onApprovalRequest (a type error, and a refusal at run time)', async () => {
    const r = rig();
    // @ts-expect-error onApprovalRequest is required: there is no default that could approve
    const p = connectAppServer(r.deps, { clientInfo: info });
    await expect(p).rejects.toMatchObject({ code: 'refused' });
    expect(r.calls).toEqual([]); // nothing was started
  });

  it('finishes initialize with the real client over the transport', async () => {
    const r = scripted();
    const client = await connectAppServer(r.deps, { clientInfo: info, onApprovalRequest: approve });
    expect(client.serverInfo.name).toBe('frapto');
    expect(client.capabilities.attachments).toBe(false);
    expect(r.writes().length).toBe(1);
    client.close();
    await tick();
    expect(r.count('appserver_stop')).toBe(1);
  });

  it('ignores an unknown notification and a NUL/BOM line from the child, and still connects', async () => {
    const r = scripted({
      beforeInit: [
        JSON.stringify({ jsonrpc: '2.0', method: 'zz.unknown', params: { a: 1 } }),
        '{"jsonrpc":"2.0","method":"x","params":{"a":"\u0000"}}',
        '\uFEFF{"jsonrpc":"2.0","method":"y"}',
        'this is not json SECRET-PEER-TEXT',
      ],
    });
    const seen: unknown[] = [];
    const client = await connectAppServer(r.deps, {
      clientInfo: info,
      onApprovalRequest: approve,
      onProtocolError: (e) => seen.push(e),
    });
    expect(client.serverInfo.name).toBe('frapto');
    expect(JSON.stringify(seen)).not.toContain('SECRET-PEER-TEXT');
    client.close();
  });

  it('a missing Node is node_missing, and nothing else is tried', async () => {
    const r = rig({
      appserver_start: () => {
        throw 'not_found';
      },
    });
    await expect(
      connectAppServer(r.deps, { clientInfo: info, onApprovalRequest: approve }),
    ).rejects.toMatchObject({ code: 'node_missing' });
    expect(r.count('appserver_start')).toBe(1);
    expect(r.count('appserver_write')).toBe(0);
  });

  it('an initialize that is never answered fails and stops the child (no retry)', async () => {
    const r = rig();
    await expect(
      connectAppServer(r.deps, {
        clientInfo: info,
        onApprovalRequest: approve,
        requestTimeoutMs: 20,
      }),
    ).rejects.toBeDefined();
    await tick();
    expect(r.count('appserver_start')).toBe(1);
    expect(r.count('appserver_write')).toBe(1);
    expect(r.count('appserver_stop')).toBe(1);
  });

  it('a child that exits during the handshake fails connect with a fixed code', async () => {
    const r = rig({
      appserver_write: () => {
        queueMicrotask(() => r.emit({ kind: 'close', reason: 'exited', code: 1 }));
        return null;
      },
    });
    const e = await connectAppServer(r.deps, {
      clientInfo: info,
      onApprovalRequest: approve,
    }).catch((x: unknown) => x);
    expect(e).toBeDefined();
    expect(JSON.stringify(e)).not.toContain('SECRET');
  });
});

describe('isOutcomeUnknown and sameRealCwd', () => {
  it('a timeout, a close, a protocol violation and an overflow are "outcome unknown"', async () => {
    const { AppServerClientError } = await import('@frapto/app-server-client');
    for (const code of [
      'timeout',
      'closed',
      'protocol_violation',
      'client_overflow',
      'aborted',
      'invalid_response',
    ] as const) {
      expect(isOutcomeUnknown(new AppServerClientError(code))).toBe(true);
    }
    for (const code of [
      'invalid_argument',
      'version_mismatch',
      'turn_in_progress',
      'rpc',
    ] as const) {
      expect(isOutcomeUnknown(new AppServerClientError(code))).toBe(false);
    }
  });
  it('anything that is not a client error is unknown too (never "it did not happen")', () => {
    expect(isOutcomeUnknown(new Error('x'))).toBe(true);
    expect(isOutcomeUnknown('timeout')).toBe(true);
    expect(isOutcomeUnknown(undefined)).toBe(true);
    expect(isOutcomeUnknown(new CodingError('closed'))).toBe(true);
    expect(isOutcomeUnknown(new CodingError('refused'))).toBe(false);
    expect(isOutcomeUnknown(new CodingError('node_missing'))).toBe(false);
  });
  it('the real cwd must equal the allowed one byte for byte', () => {
    expect(sameRealCwd('/work/a', '/work/a')).toBe(true);
    expect(sameRealCwd('/work/a', '/work/a/')).toBe(false);
    expect(sameRealCwd('/work/a', '/work/b')).toBe(false);
    expect(sameRealCwd('/work/a', '/WORK/a')).toBe(false);
    expect(sameRealCwd('/work/a', '/work/a\u0000')).toBe(false);
    expect(sameRealCwd('/work/a', 5)).toBe(false);
    expect(sameRealCwd('', '')).toBe(false);
  });
});
