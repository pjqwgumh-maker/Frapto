// SPDX-License-Identifier: Apache-2.0
// The invoke/Channel stand-in (support/shell.ts) for `appserver_*`, exercised from the page the way Tauri's
// `Channel` does it: a callback registered with transformCallback, an `__CHANNEL__:<id>` argument, messages
// delivered as { message, index }. It proves the stand-in, not the shell (the shell has never run here).
import { expect, test } from '../support/fixtures';

interface Probe {
  events: unknown[];
  errors: string[];
}

test('appserver stand-in: start, write, answer in order, stop; refuses what Rust refuses', async ({
  page,
  shell,
}) => {
  shell.appServer.onLine = (line) => {
    const f = JSON.parse(line) as { id?: number };
    shell.appServer.emit({
      kind: 'line',
      text: JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { ok: 1 } }),
    });
    shell.appServer.emit({ kind: 'stderr', bytes: 5 });
  };
  await page.goto('/');
  const events = () =>
    page.evaluate(() => (window as unknown as { __probe: Probe }).__probe.events.length);
  await page.evaluate(async () => {
    const w = window as unknown as {
      __TAURI_INTERNALS__: {
        transformCallback(f: (m: unknown) => void): number;
        invoke(cmd: string, args: unknown): Promise<unknown>;
      };
    };
    const t = w.__TAURI_INTERNALS__;
    const out: Probe = { events: [], errors: [] };
    (window as unknown as { __probe: Probe; __call: unknown }).__probe = out;
    const pending = new Map<number, unknown>();
    let next = 0;
    const id = t.transformCallback((raw) => {
      const { message, index } = raw as { message: unknown; index: number };
      pending.set(index, message);
      while (pending.has(next)) {
        out.events.push(pending.get(next));
        pending.delete(next);
        next++;
      }
    });
    const call = async (cmd: string, args: unknown) => {
      try {
        return await t.invoke(cmd, args);
      } catch (e) {
        out.errors.push(`${cmd}:${String(e)}`);
        return undefined;
      }
    };
    await call('appserver_start', { onEvent: `__CHANNEL__:${id}` });
    await call('appserver_start', { onEvent: `__CHANNEL__:${id}` });
    await call('appserver_write', {
      line: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
    });
    await call('appserver_write', {
      line: '{"jsonrpc":"2.0","id":2,"method":"trust.grant","params":{}}',
    });
    await call('appserver_write', { line: '{"jsonrpc":"2.0","id":3,"method":"session.send"}\n{}' });
    await call('appserver_write', {
      line: '{"jsonrpc":"2.0","id":4,"method":"session.send","params":{}}',
    });
    (window as unknown as { __call: unknown }).__call = call;
  });
  await expect.poll(events).toBe(4);
  await page.evaluate(async () => {
    const call = (window as unknown as { __call: (c: string, a: unknown) => Promise<unknown> })
      .__call;
    await call('appserver_stop', {});
  });
  await expect.poll(events).toBe(5);
  await page.evaluate(async () => {
    const call = (window as unknown as { __call: (c: string, a: unknown) => Promise<unknown> })
      .__call;
    await call('appserver_write', { line: '{"jsonrpc":"2.0","id":5,"method":"session.send"}' });
  });
  const probe = await page.evaluate(() => (window as unknown as { __probe: Probe }).__probe);
  expect(probe.errors).toEqual([
    'appserver_start:already_running',
    'appserver_write:refused',
    'appserver_write:invalid',
    'appserver_write:not_running',
  ]);
  expect(shell.appServer.written.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([1, 4]);
  expect(probe.events).toEqual([
    { kind: 'line', text: '{"jsonrpc":"2.0","id":1,"result":{"ok":1}}' },
    { kind: 'stderr', bytes: 5 },
    { kind: 'line', text: '{"jsonrpc":"2.0","id":4,"result":{"ok":1}}' },
    { kind: 'stderr', bytes: 5 },
    { kind: 'close', reason: 'stopped' },
  ]);
  expect(shell.appServer.starts).toBe(1);
  expect(shell.appServer.stops).toBe(1);
  expect(shell.unknownCommands).toEqual([]);
});
