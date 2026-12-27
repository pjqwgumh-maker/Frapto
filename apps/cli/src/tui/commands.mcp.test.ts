// SPDX-License-Identifier: Apache-2.0
//
// /mcp, /sandbox and the MCP line of /status as plain text: what a person is told about the MCP servers and the
// sandbox, in words (a state is never only a colour), in both languages, with nothing a server supplied able to
// reach the terminal as a control sequence, and never the command line of a server.
import type { McpServerStatus, SandboxStatus } from '@frapto/agent-core';
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../messages/index.ts';
import { COMMANDS, parseSlash, planCommand } from './commands.ts';
import { isExternalTool, mcpLines, mcpShort, mcpStatusLine, sandboxLines } from './mcp-view.ts';

const srv = (over: Partial<McpServerStatus> = {}): McpServerStatus => ({
  name: 'files',
  state: 'ready',
  tools: 3,
  dropped: 0,
  sandbox: 'active',
  cwd: 'private',
  listChanged: 0,
  ...over,
});
const en = createTranslator('en');
const ja = createTranslator('ja');
const plan = (line: string, busy = false) =>
  planCommand(parseSlash(line)!, { busy, mode: 'suggest', route: 'frapto/auto' });

describe('the commands', () => {
  it('/mcp and /sandbox are commands, they answer while a turn runs, and they are in /help', () => {
    expect(plan('/mcp')).toEqual({ do: 'mcp' });
    expect(plan('/sandbox')).toEqual({ do: 'sandbox' });
    expect(plan('/mcp', true)).toEqual({ do: 'mcp' });
    expect(plan('/sandbox', true)).toEqual({ do: 'sandbox' });
    for (const n of ['mcp', 'sandbox']) {
      const c = COMMANDS.find((x) => x.name === n);
      expect(c?.usage).toBe(`/${n}`);
      expect(en(c!.help)).not.toBe(ja(c!.help));
    }
  });
});

describe('/mcp', () => {
  it('/mcp lists servers with state and tool count and never the command line', () => {
    const text = mcpLines(en, [
      srv(),
      srv({ name: 'docs', state: 'failed', tools: 0, failure: 'start_failed' }),
    ]).join('\n');
    expect(text).toMatch(/files: ready/);
    expect(text).toMatch(/tools: 3/);
    expect(text).toMatch(/docs: failed/);
    expect(text).toMatch(/start_failed/);
    expect(text).not.toMatch(/command|argv|args|env/i);
  });

  it('says every state in words, in both languages, and the two languages differ', () => {
    const states: McpServerStatus['state'][] = [
      'starting',
      'ready',
      'idle',
      'reconnecting',
      'failed',
      'disabled',
    ];
    for (const s of states) {
      const a = mcpLines(en, [srv({ state: s })]).join('\n');
      const b = mcpLines(ja, [srv({ state: s })]).join('\n');
      expect(a).toContain(s);
      expect(b).not.toBe(a);
      expect(b).not.toMatch(/\{|undefined/);
    }
  });

  it('says not sandboxed for none and off servers, and not for an active one', () => {
    const said = 'not sandboxed: the server runs with your full user rights and network';
    expect(mcpLines(en, [srv({ sandbox: 'none' })]).join('\n')).toContain(said);
    expect(mcpLines(en, [srv({ sandbox: 'off' })]).join('\n')).toContain(said);
    expect(mcpLines(en, [srv({ sandbox: 'active' })]).join('\n')).not.toMatch(/not sandboxed/);
    expect(mcpLines(ja, [srv({ sandbox: 'none' })]).join('\n')).not.toContain(said);
  });

  it('shows the sandbox state and the working directory of each server', () => {
    const t = mcpLines(en, [srv({ cwd: 'project', sandbox: 'off' })]).join('\n');
    expect(t).toMatch(/sandbox: off/);
    expect(t).toMatch(/directory: project/);
  });

  it('counts dropped and blocked tools, and says nothing of them when there are none', () => {
    const t = mcpLines(en, [srv({ dropped: 2, blocked: 4 })]).join('\n');
    expect(t).toMatch(/not added: 2/);
    expect(t).toMatch(/blocked: 4/);
    const none = mcpLines(en, [srv()]).join('\n');
    expect(none).not.toMatch(/dropped|not added|blocked/);
  });

  it('says so when no server is configured', () => {
    expect(mcpLines(en, []).join('\n')).toMatch(/No MCP servers/);
    expect(mcpLines(ja, []).join('\n')).not.toMatch(/No MCP servers/);
  });

  it('what a server supplied cannot carry a control sequence to the terminal', () => {
    const t = mcpLines(en, [
      srv({
        name: 'x\u001b[31mred\u001b]0;pwn\u0007\u202e',
        failure: 'a\u001b[2Jb' as never,
        state: 'weird\u001b[1m' as never,
      }),
    ]).join('\n');
    expect(t).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f\u202e]/);
  });
});

describe('/sandbox', () => {
  const off: SandboxStatus = { state: 'off' };
  const active = (network: boolean): SandboxStatus => ({
    state: 'active',
    kind: 'bubblewrap',
    network,
    unixSockets: false,
  });
  const none = (reason: string): SandboxStatus =>
    ({ state: 'unavailable', reason }) as SandboxStatus;

  it('/sandbox says none honestly when unavailable, with the reason, and that commands run without one', () => {
    const t = sandboxLines(en, { status: none('tool_missing'), mode: 'auto' }).join('\n');
    expect(t).toMatch(/none \(reason: tool_missing\)/);
    expect(t).toMatch(/run without one/);
    expect(t).not.toMatch(/active|bubblewrap/);
  });

  it('required and unavailable says commands are refused', () => {
    const t = sandboxLines(en, { status: none('self_test_failed'), mode: 'required' }).join('\n');
    expect(t).toMatch(/required but none \(reason: self_test_failed\)/);
    expect(t).toMatch(/refused/);
    expect(t).toMatch(/refused until a sandbox is available/);
  });

  it('active says the kind, whether the network is cut, and the unix-socket caveat', () => {
    const cut = sandboxLines(en, { status: active(true), mode: 'auto' }).join('\n');
    expect(cut).toMatch(/bubblewrap, network off/);
    expect(cut).toMatch(/unix sockets/);
    const open = sandboxLines(en, { status: active(false), mode: 'auto' }).join('\n');
    expect(open).toMatch(/bubblewrap, network not blocked/);
  });

  it('off says off, and ja differs from en everywhere', () => {
    expect(sandboxLines(en, { status: off, mode: 'off' }).join('\n')).toMatch(/sandbox: off/);
    for (const [status, mode] of [
      [off, 'off'],
      [active(true), 'auto'],
      [none('unsupported_os'), 'auto'],
    ] as const) {
      const a = sandboxLines(en, { status, mode }).join('\n');
      const b = sandboxLines(ja, { status, mode }).join('\n');
      expect(b).not.toBe(a);
    }
  });

  it('a reason that is not a plain code word is cleaned', () => {
    const t = sandboxLines(en, {
      status: none('x\u001b[31m'),
      mode: 'auto',
    }).join('\n');
    expect(t).not.toMatch(/\u001b/);
  });
});

describe('/status', () => {
  it('/status shows the sandbox line and one MCP line when servers exist', () => {
    expect(mcpStatusLine(en, [])).toEqual([]);
    const lines = mcpStatusLine(en, [
      srv(),
      srv({ name: 'b', state: 'failed' }),
      srv({ name: 'c', state: 'starting', blocked: 2 }),
    ]);
    expect(lines[0]).toMatch(/MCP servers: 3 \(1 ready, 2 not ready\)/);
    expect(lines[0]).toMatch(/\/mcp/);
    expect(lines.join('\n')).toMatch(/MCP tools blocked: 2/);
    expect(mcpStatusLine(ja, [srv()])[0]).not.toMatch(/MCP servers: 1/);
  });
});

describe('/mcp failure codes in words', () => {
  const codes = [
    'start_failed',
    'startup_timeout',
    'protocol',
    'crashed',
    'sandbox_required',
    'aborted',
  ] as const;
  it('a known failure code is said in words in the language of the person, the code stays for support', () => {
    for (const code of codes) {
      const e = mcpLines(en, [srv({ state: 'failed', failure: code })]).join('\n');
      const j = mcpLines(ja, [srv({ state: 'failed', failure: code })]).join('\n');
      expect(e, code).toContain(`(${code})`);
      expect(j, code).toContain(`${code}）`);
      const strip = (x: string) => x.split('\n').find((l) => l.includes(`${code}`))!;
      expect(strip(j), code).not.toBe(strip(e));
      expect(strip(j), code).toMatch(/[぀-ヿ一-鿿]/); // Japanese text, not the raw code alone
    }
  });
  it('a code this version does not know is shown as it is, cleaned', () => {
    const j = mcpLines(ja, [srv({ state: 'failed', failure: 'new_thing' as never })]).join('\n');
    expect(j).toContain('new_thing');
  });
});

describe('what is an external tool', () => {
  it('only a name that starts with mcp__ is (case-insensitive); a lookalike is not', () => {
    for (const yes of ['mcp__fake__echo', 'MCP__a__b', 'Mcp__x'])
      expect(isExternalTool(yes), yes).toBe(true);
    for (const no of [
      'mcp_fake_echo',
      'xmcp__a__b',
      'run_command',
      'mcp',
      'mcp_',
      '_mcp__a',
      ' mcp__a',
      '',
    ])
      expect(isExternalTool(no), no).toBe(false);
  });
});

describe('the short status says when a server needs attention', () => {
  const short = (list: McpServerStatus[]) => mcpShort(en, list);
  it('reconnecting and failed and blocked count as needing attention, disabled and idle do not', () => {
    const ok = short([srv(), srv({ name: 'b' })]);
    expect(ok).toBe(en('tui.status.mcp_short', { ready: 2, count: 2 }));
    for (const bad of [
      srv({ state: 'reconnecting' }),
      srv({ state: 'failed' }),
      srv({ blocked: 2 }),
    ])
      expect(short([srv(), bad]), JSON.stringify(bad)).toBe(
        en('tui.status.mcp_short_bad', { ready: bad.state === 'ready' ? 2 : 1, count: 2, bad: 1 }),
      );
    for (const calm of [
      srv({ state: 'disabled' }),
      srv({ state: 'idle' }),
      srv({ state: 'starting' }),
    ])
      expect(short([srv(), calm]), calm.state).toBe(
        en('tui.status.mcp_short', { ready: 1, count: 2 }),
      );
  });
  it('the counts are clamped to counts: a negative or fake number is nothing', () => {
    expect(short([srv({ blocked: -5 as never, dropped: 'x' as never })])).toBe(
      en('tui.status.mcp_short', { ready: 1, count: 1 }),
    );
  });
});
