// SPDX-License-Identifier: Apache-2.0
// The Node transport against REAL child processes (`node -e <script>`): what it spawns, with which environment, what
// it does when the child dies. Nothing here waits for a wall-clock time: every wait is for an event.
import { MAX_TIMER_MS } from '@frapto/app-server-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnAppServer, sweepOrphans } from './node';
import { FakeClock, settle, until } from './testkit';
import type { Transport, TransportCloseInfo } from './transport';

const kills: (() => void)[] = [];
afterEach(() => {
  for (const k of kills.splice(0)) k();
});

function start(script: string, o: { args?: string[]; env?: Record<string, string> } = {}) {
  const h = spawnAppServer({
    command: process.execPath,
    args: ['-e', script, ...(o.args ?? [])],
    env: o.env ?? {},
  });
  kills.push(() => h.kill('SIGKILL'));
  return h;
}

function collect(t: Transport): { text: () => string; closed: Promise<TransportCloseInfo> } {
  const parts: Uint8Array[] = [];
  t.onData((c) => void parts.push(c));
  const closed = new Promise<TransportCloseInfo>((r) => t.onClose(r));
  return {
    text: () => new TextDecoder().decode(Buffer.concat(parts)),
    closed,
  };
}

describe('spawnAppServer', () => {
  it('spawnAppServer uses shell:false and passes only the given environment', async () => {
    process.env['FRAPTO_T15_LEAK'] = 'leaked-from-parent';
    try {
      const h = start(
        'process.stdout.write(JSON.stringify({env: process.env, argv: process.argv.slice(1)}) + "\\n")',
        {
          args: ['a && echo INJECTED; $(echo INJECTED)', '`id`'],
          env: { ONLY_THIS: 'yes' },
        },
      );
      const c = collect(h.transport);
      const info = await c.closed;
      expect(info).toEqual({ reason: 'exit', code: 0 });
      const out = JSON.parse(c.text()) as { env: Record<string, string>; argv: string[] };
      // the parent's variables are not inherited (node itself may add none of its own)
      expect(out.env['ONLY_THIS']).toBe('yes');
      expect(out.env['FRAPTO_T15_LEAK']).toBeUndefined();
      // ... except the child mark, which spawnAppServer adds itself (a random identifier, not a secret)
      expect(Object.keys(out.env).filter((k) => k !== 'ONLY_THIS')).toEqual(['FRAPTO_CHILD_MARK']);
      expect(out.env['FRAPTO_CHILD_MARK']).toBe(h.childMark);
      expect(h.childMark).toMatch(/^[0-9a-f]{32}$/);
      // arguments are passed as they are: no shell looked at them
      expect(out.argv).toEqual(['a && echo INJECTED; $(echo INJECTED)', '`id`']);
    } finally {
      delete process.env['FRAPTO_T15_LEAK'];
    }
  });

  it('a command with shell syntax is a file name, not a command line', async () => {
    const h = spawnAppServer({ command: `${process.execPath} -e 1; echo INJECTED`, env: {} });
    kills.push(() => h.kill('SIGKILL'));
    const c = collect(h.transport);
    const info = await c.closed;
    expect(info.reason).toBe('error');
    expect(c.text()).toBe('');
  });

  it('the transport carries bytes both ways; closing it ends the child (stdin EOF) with exit 0', async () => {
    const h = start(
      'process.stdin.on("data", d => process.stdout.write(d)); process.stdin.on("end", () => process.exit(0))',
    );
    const c = collect(h.transport);
    expect(h.transport.write(new TextEncoder().encode('ping\n'))).toBeTypeOf('boolean');
    while (!c.text().includes('ping')) await new Promise((r) => setTimeout(r, 1));
    h.transport.close();
    expect(await c.closed).toEqual({ reason: 'exit', code: 0 });
  });

  it('spawnAppServer: killing the child closes the transport with reason exit', async () => {
    const h = start('setInterval(() => {}, 1000)');
    const c = collect(h.transport);
    h.kill();
    const info = await c.closed;
    expect(info.reason).toBe('exit');
    // killed by a signal: no exit code
    expect(info.code).toBeUndefined();
  });

  it('a child that exits with a code reports it', async () => {
    const h = start('process.exit(7)');
    expect(await collect(h.transport).closed).toEqual({ reason: 'exit', code: 7 });
  });

  it('a command that does not exist closes with reason error and does not throw', async () => {
    const h = spawnAppServer({ command: '/nonexistent/frapto-xyz', env: {} });
    kills.push(() => h.kill());
    expect((await collect(h.transport).closed).reason).toBe('error');
    expect(() => h.transport.write(new Uint8Array([1]))).not.toThrow();
    expect(() => h.kill()).not.toThrow();
  });

  it('stderr is an async iterable of text; it never reaches the transport', async () => {
    const h = start('process.stderr.write("diag line\\n"); process.stdout.write("out\\n")');
    const c = collect(h.transport);
    let err = '';
    for await (const chunk of h.stderr) err += chunk;
    await c.closed;
    expect(err).toBe('diag line\n');
    expect(c.text()).toBe('out\n');
  });

  it('stderr that nobody reads is bounded and does not stop the child', async () => {
    const h = start(
      'const l = "x".repeat(65536); for (let i = 0; i < 64; i++) process.stderr.write(l); process.stdout.write("done\\n")',
    );
    const c = collect(h.transport);
    expect((await c.closed).reason).toBe('exit');
    expect(c.text()).toBe('done\n');
    let total = 0;
    for await (const chunk of h.stderr) total += chunk.length;
    expect(total).toBeLessThanOrEqual(1_048_576);
    expect(total).toBeGreaterThan(0);
  });

  it('the token is never in argv: the API has no place for one and the child sees only the env it was given', async () => {
    const h = start('process.stdout.write(JSON.stringify(process.argv) + "\\n")', {
      env: { FRAPTO_RELAY_TOKEN: 'tok-not-in-argv' },
    });
    const c = collect(h.transport);
    await c.closed;
    expect(c.text()).not.toContain('tok-not-in-argv');
  });

  it('NODE_OPTIONS, NODE_PATH, LD_* and DYLD_* are not passed on (unless asked for)', async () => {
    const env = {
      NODE_OPTIONS: '--no-warnings',
      NODE_PATH: '/x',
      LD_PRELOAD: '/y',
      DYLD_INSERT_LIBRARIES: '/z',
      KEEP: 'yes',
    };
    const script = 'process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))';
    const c = collect(start(script, { env }).transport);
    await c.closed;
    expect(JSON.parse(c.text())).toEqual(['FRAPTO_CHILD_MARK', 'KEEP']);
    const h = spawnAppServer({
      command: process.execPath,
      args: ['-e', script],
      env,
      allowUnsafeEnv: true,
    });
    kills.push(() => h.kill('SIGKILL'));
    const c2 = collect(h.transport);
    await c2.closed;
    expect(JSON.parse(c2.text())).toEqual([
      'DYLD_INSERT_LIBRARIES',
      'FRAPTO_CHILD_MARK',
      'KEEP',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'NODE_PATH',
    ]);
  });

  it('stderr is text without terminal control sequences, and a long line is cut', async () => {
    const h = start(
      'process.stderr.write("a\\u001b]0;pwn\\u0007b\\u001b[2Jc\\u009b31md\\r\\n" + "x".repeat(20000) + "\\n"); process.stderr.write("tail")',
    );
    const lines: string[] = [];
    for await (const part of h.stderr) lines.push(part);
    const text = lines.join('');
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(text.startsWith('abcd\n')).toBe(true);
    expect(text.endsWith('tail')).toBe(true);
    expect(Math.max(...text.split('\n').map((l) => l.length))).toBeLessThanOrEqual(4096);
  });

  it('the transport closes when the child exits even if a grandchild keeps stdout open', async () => {
    const clock = {
      // only the short stream grace fires at once; the escalation (5 s, then SIGTERM) must not
      setTimeout: (cb: () => void, ms: number) => void (ms <= 250 && queueMicrotask(cb)),
      clearTimeout: () => undefined,
    };
    const script =
      'const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},20000)"], {stdio: ["ignore", "inherit", "inherit"]});' +
      'process.stdout.write(String(c.pid) + "\\n"); process.stdin.on("end", () => process.exit(0)); process.stdin.resume()';
    const h = spawnAppServer({ command: process.execPath, args: ['-e', script], env: {}, clock });
    let pid = 0;
    try {
      const c = collect(h.transport);
      await until(() => c.text().includes('\n')); // the pid is known before the child is told to end
      pid = Number(c.text().trim());
      h.transport.close();
      const info = await c.closed;
      expect(info).toEqual({ reason: 'exit', code: 0 });
      expect(() => process.kill(pid, 0)).not.toThrow(); // the grandchild still lives: the close did not wait for it
    } finally {
      if (pid > 0) process.kill(pid, 'SIGKILL');
    }
  });

  it('close() ends stdin; a child that ignores it gets SIGTERM after the grace, then SIGKILL', async () => {
    const clock = new FakeClock();
    const script =
      'process.on("SIGTERM", () => { process.stdout.write("term"); process.exit(0) }); process.stdout.write("up\\n"); setInterval(() => {}, 1000)';
    const h = spawnAppServer({ command: process.execPath, args: ['-e', script], env: {}, clock });
    kills.push(() => h.kill('SIGKILL'));
    const c = collect(h.transport);
    await until(() => c.text().includes('up'));
    h.transport.close();
    expect(clock.timers).toBe(1);
    clock.advance(5_000);
    expect(await c.closed).toEqual({ reason: 'exit', code: 0 });
    expect(c.text()).toContain('term');

    const h2 = spawnAppServer({
      command: process.execPath,
      args: [
        '-e',
        'process.on("SIGTERM", () => {}); process.stdout.write("up\\n"); setInterval(() => {}, 1000)',
      ],
      env: {},
      clock,
    });
    kills.push(() => h2.kill('SIGKILL'));
    const c2 = collect(h2.transport);
    await until(() => c2.text().includes('up'));
    h2.transport.close();
    clock.advance(5_000); // SIGTERM: ignored
    await settle(20);
    clock.advance(5_000); // SIGKILL
    expect((await c2.closed).reason).toBe('exit');
  });

  it('a given childMark is used; a bad one is replaced by a fresh mark', async () => {
    const ok = 'abcdef0123456789abcdef0123456789';
    const read = 'process.stdout.write(process.env.FRAPTO_CHILD_MARK)';
    const a = spawnAppServer({
      command: process.execPath,
      args: ['-e', read],
      env: {},
      childMark: ok,
    });
    expect(a.childMark).toBe(ok);
    const ca = collect(a.transport);
    await ca.closed;
    expect(ca.text()).toBe(ok);
    const b = spawnAppServer({
      command: process.execPath,
      args: ['-e', read],
      env: { FRAPTO_CHILD_MARK: 'caller-set' },
      childMark: 'not a mark',
    });
    expect(b.childMark).toMatch(/^[0-9a-f]{32}$/);
    expect(b.childMark).not.toBe('not a mark');
    const cb = collect(b.transport);
    await cb.closed;
    expect(cb.text()).toBe(b.childMark);
  });

  it("pid is the child's pid and undefined after exit", async () => {
    const h = start(
      'process.stdout.write(String(process.pid) + "\\n"); process.stdin.on("end", () => process.exit(0)); process.stdin.resume()',
    );
    const c = collect(h.transport);
    await until(() => c.text().includes('\n'));
    expect(typeof h.pid).toBe('number');
    expect(h.pid).toBe(Number(c.text().trim()));
    h.transport.close();
    await c.closed;
    expect(h.pid).toBeUndefined();
  });

  it('pid is undefined when the command could not be started', async () => {
    const h = spawnAppServer({ command: '/nonexistent/frapto-t2', env: {} });
    expect(h.pid).toBeUndefined();
    expect(await h.closeAndWait()).toEqual({ exitCode: null, signal: null, timedOut: false });
  });

  it('closeAndWait resolves with the exit code after stdin is closed', async () => {
    const clock = new FakeClock();
    const h = spawnAppServer({
      command: process.execPath,
      args: ['-e', 'process.stdin.on("end", () => process.exit(3)); process.stdin.resume()'],
      env: {},
      clock,
    });
    kills.push(() => h.kill('SIGKILL'));
    expect(await h.closeAndWait()).toEqual({ exitCode: 3, signal: null, timedOut: false });
    // the escalation timers did not outlive the child (the stream-grace timer is armed after 'exit' and cleared on
    // 'close': wait for that event, not for a time)
    await until(() => clock.timers === 0);
    // and once it is gone, asking again answers at once with the same outcome
    expect(await h.closeAndWait()).toEqual({ exitCode: 3, signal: null, timedOut: false });
  });

  it('closeAndWait escalates to SIGTERM then SIGKILL for a server that ignores EOF', async () => {
    const clock = new FakeClock();
    const script =
      'process.on("SIGTERM", () => { process.stdout.write("term\\n"); process.exit(0) }); process.stdout.write("up\\n"); setInterval(() => {}, 1000)';
    const h = spawnAppServer({ command: process.execPath, args: ['-e', script], env: {}, clock });
    kills.push(() => h.kill('SIGKILL'));
    const c = collect(h.transport);
    await until(() => c.text().includes('up'));
    const done = h.closeAndWait(1234);
    clock.advance(1233); // not yet
    await settle(20);
    expect(c.text()).not.toContain('term');
    clock.advance(1); // SIGTERM, which this server obeys
    expect(await done).toEqual({ exitCode: 0, signal: null, timedOut: true });

    const h2 = spawnAppServer({
      command: process.execPath,
      args: [
        '-e',
        'process.on("SIGTERM", () => {}); process.stdout.write("up\\n"); setInterval(() => {}, 1000)',
      ],
      env: {},
      clock,
    });
    kills.push(() => h2.kill('SIGKILL'));
    const c2 = collect(h2.transport);
    await until(() => c2.text().includes('up'));
    const done2 = h2.closeAndWait(); // the default: 5 000 ms, then 2 000 ms
    clock.advance(4_999);
    clock.advance(1); // SIGTERM: ignored
    await settle(20);
    clock.advance(1_999);
    await settle(20);
    clock.advance(1); // SIGKILL
    expect(await done2).toEqual({ exitCode: null, signal: 'SIGKILL', timedOut: true });
  });

  it('sweepOrphans is re-exported for the host that started the server', () => {
    expect(typeof sweepOrphans).toBe('function');
    expect(sweepOrphans('0123456789abcdef', { procDir: '/nonexistent/frapto-t2' }).skipped).toBe(
      'unsupported',
    );
  });

  describe('closeAndWait validates its timeout', () => {
    /** A fake clock that records the delay of every timer asked for. */
    class RecordingClock extends FakeClock {
      delays: number[] = [];
      override setTimeout(cb: () => void, ms: number): unknown {
        this.delays.push(ms);
        return super.setTimeout(cb, ms);
      }
    }
    const idle = (clock: RecordingClock) => {
      const h = spawnAppServer({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        env: {},
        clock,
      });
      kills.push(() => h.kill('SIGKILL'));
      return h;
    };

    it.each([Number.POSITIVE_INFINITY, 2 ** 31, 3e9, Number.MAX_SAFE_INTEGER])(
      'a timeout of %s is clamped to the timer ceiling: the live child is not ended at once',
      async (ms) => {
        const clock = new RecordingClock();
        const h = idle(clock);
        const done = h.closeAndWait(ms);
        expect(clock.delays).toEqual([MAX_TIMER_MS]);
        await settle(30);
        expect(h.pid).toBeDefined(); // still running: stdin was closed, nothing was signalled
        clock.advance(MAX_TIMER_MS); // the (very long) wait is over: SIGTERM ends it
        const r = await done;
        expect(r).toMatchObject({ signal: 'SIGTERM', timedOut: true });
      },
    );

    it.each([Number.NaN, -1, -Number.EPSILON, Number.NEGATIVE_INFINITY, '5' as unknown as number])(
      'a timeout of %s is refused with a RangeError and nothing is signalled',
      async (ms) => {
        const clock = new RecordingClock();
        const h = idle(clock);
        await expect(h.closeAndWait(ms)).rejects.toThrow(RangeError);
        expect(clock.delays).toEqual([]);
        await settle(30);
        expect(h.pid).toBeDefined();
      },
    );

    it('0 is allowed (end it now) and the default is 5 000 ms', async () => {
      const clock = new RecordingClock();
      const h = idle(clock);
      const d = h.closeAndWait();
      expect(clock.delays).toEqual([5_000]);
      clock.advance(5_000);
      clock.advance(2_000);
      expect((await d).timedOut).toBe(true);
      const c2 = new RecordingClock();
      const h2 = idle(c2);
      const d2 = h2.closeAndWait(0);
      expect(c2.delays).toEqual([0]);
      c2.advance(0);
      expect((await d2).signal).toBe('SIGTERM');
    });
  });
});
