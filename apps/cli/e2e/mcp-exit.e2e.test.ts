// SPDX-License-Identifier: Apache-2.0
//
// The interactive mode of the BUILT bundle on a real pseudo terminal with an MCP server running (a stubborn one: it
// ignores the end of its input and SIGTERM and has a grandchild, so only a kill ends it): every way out leaves no server
// behind, and the terminal is given back. The `-p` and `app-server` ways out are apps/cli/src/mcp.exit.test.ts.
import {
  killAllWith,
  processesWith,
  waitFor,
  writeFakeServer,
} from '@frapto/agent-core/mcp/testing';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll, say, startStack, type Stack } from './helpers.ts';
import { spawnPty, type PtySession } from './pty.ts';

const tags: string[] = [];
afterEach(async () => {
  for (const t of tags.splice(0)) killAllWith(t);
  await disposeAll();
});

let seq = 0;
async function startWithServer(s: Stack): Promise<{ p: PtySession; tag: string }> {
  seq++;
  const tag = `frapto-e2exit-${process.pid}-${seq}`;
  tags.push(tag);
  const script = writeFakeServer(join(s.base, 'bin'));
  mkdirSync(join(s.fraptoHome, 'config'), { recursive: true });
  const cfg = {
    tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    ignoreEof: true,
    ignoreTerm: true,
    grandchild: tag,
    tag,
  };
  writeFileSync(
    join(s.fraptoHome, 'config', 'cli.toml'),
    [
      '[mcp.servers.fake]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([script, 'mcp', JSON.stringify(cfg)])}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  s.up.script([say('x')]);
  const p = await spawnPty([], { cwd: s.workspace(), env: s.env() });
  await p.until((x) => x.includes('frapto'), 'the welcome');
  await p.ready();
  expect(
    await waitFor(() => processesWith(tag).length >= 2, 30_000),
    'the server did not start',
  ).toBe(true);
  return { p, tag };
}

const gone = async (tag: string, what: string): Promise<void> => {
  const ok = await waitFor(() => processesWith(tag).length === 0, 30_000);
  expect(ok, `${what}: left ${JSON.stringify(processesWith(tag).map((x) => x.pid))}`).toBe(true);
};

describe('the TUI and MCP servers: every way out leaves none behind', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('%s: exit %i, the servers are gone', async (sig, code) => {
    const s = await startStack();
    const { p, tag } = await startWithServer(s);
    p.signal(sig);
    const exit = await p.exit;
    expect(exit.code).toBe(code);
    expect(exit.tty).toEqual({ icanon: true, echo: true });
    await gone(tag, sig);
  });

  it('SIGHUP and a hung-up terminal: exit 129, the servers are gone', async () => {
    const s = await startStack();
    const first = await startWithServer(s);
    first.p.signal('SIGHUP');
    expect((await first.p.exit).code).toBe(129);
    await gone(first.tag, 'SIGHUP');
    const second = await startWithServer(s);
    second.p.hangup();
    expect((await second.p.exit).code).toBe(129);
    await gone(second.tag, 'hangup');
  });

  it('Ctrl-D (the ordinary way out): exit 0, the servers are gone', async () => {
    const s = await startStack();
    const { p, tag } = await startWithServer(s);
    await p.write('\x04');
    expect((await p.exit).code).toBe(0);
    await gone(tag, 'Ctrl-D');
  });

  it('a second signal does not wait for the clean stop and still leaves none', async () => {
    const s = await startStack();
    const { p, tag } = await startWithServer(s);
    p.signal('SIGTERM');
    p.signal('SIGTERM');
    expect((await p.exit).code).toBe(143);
    await gone(tag, 'second signal');
  });
});
