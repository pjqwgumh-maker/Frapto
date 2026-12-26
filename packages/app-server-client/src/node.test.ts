// SPDX-License-Identifier: Apache-2.0
// The Node transport against REAL child processes (`node -e <script>`): what it spawns, with which environment, what
// it does when the child dies. Nothing here waits for a wall-clock time: every wait is for an event.
import { afterEach, describe, expect, it } from 'vitest';
import { spawnAppServer } from './node';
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
      expect(Object.keys(out.env).filter((k) => k !== 'ONLY_THIS')).toEqual([]);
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
});
