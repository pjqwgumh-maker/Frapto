// SPDX-License-Identifier: Apache-2.0
// docs/cli.md must state the limits of the sandbox, MCP and generated media, and its cli.toml keys must be the keys
// config.ts accepts (both directions). The phrases are pinned on purpose: dropping a limit from the text fails here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { KNOWN_PATHS, SERVER_KEYS } from './config.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const doc = readFileSync(join(root, 'docs/cli.md'), 'utf8');
/** The text with line breaks and runs of spaces folded, so a phrase may wrap in the file. */
const flat = doc.replace(/\s+/g, ' ');

describe('docs/cli.md has the sections and the stated limits', () => {
  it('has the headings', () => {
    for (const h of [
      '## Shell sandbox',
      '## MCP servers',
      '#### `[sandbox]`',
      '#### `[mcp]`',
      '#### `[media]`',
      '### Limits of the sandbox, MCP and generated media',
      '### Looking at the state',
    ]) {
      expect(doc, h).toContain(h);
    }
  });

  const limits: [string, RegExp][] = [
    [
      'MCP tools always ask, also in full-auto',
      /MCP tools are always confirmed, and not even `full-auto` makes them automatic/,
    ],
    ['a project cannot add a server', /A project file cannot add a server/],
    ['no HTTP MCP', /HTTP \(streamable HTTP, SSE\) MCP servers are not supported/],
    ['the sandbox is off by default', /It is \*\*off by default\*\*/],
    [
      'detection is a self-test, "none" when unusable',
      /Detection is a self-test[^]*shows \*\*none\*\* with a reason/,
    ],
    [
      'macOS and Windows UNVERIFIED',
      /macOS[^.]*Windows[^.]*\*\*UNVERIFIED\*\*|\*\*UNVERIFIED:\*\* a non-root user[^]*macOS[^]*Windows/,
    ],
    ['deny list, not an enumeration', /It is a deny list, not an enumeration/],
    ['no CPU or memory limits for servers', /CPU and memory of a server are not limited/],
    ['sweepOrphans after SIGKILL, Linux only', /sweepOrphans[^]*on Linux only/],
    [
      'a server without the sandbox is not sandboxed',
      /\*\*A server runs without the sandbox, with your full rights and your network/,
    ],
    [
      'network = true for npx and HTTP API servers',
      /`network = true`[^]*npx[^]*HTTP API|npx[^]*HTTP API[^]*`network = true`/,
    ],
    ['[mcp] require_sandbox', /`\[mcp\] require_sandbox =\s*true`/],
    [
      'relay running total is daily_budget_usd; CLI has session_max_cost_usd',
      /`daily_budget_usd`, which is off by default \(0 = unlimited\); the CLI's own limit is `session_max_cost_usd`/,
    ],
    ['generate_* off by default, always a cost limit', /off by default[^]*max_cost_usd/],
    ['image input unsupported', /Image input is not supported/],
    ['absent protected paths can be created', /does \*\*not exist yet\*\* cannot be protected/],
    [
      '.git new entries and FRAPTO.md writable',
      /\.git\/`\*\* [^]*\*\*`FRAPTO\.md`\*\*[^]*writable in the sandbox/,
    ],
    ['abstract sockets', /abstract\*\* unix sockets are not isolated/],
    ['unix sockets outside /run and /tmp', /outside `\/run` and `\/tmp`/],
    ['/etc readable', /`\/etc` stays readable/],
    ['no rlimits', /No limits on CPU, memory, processes or disk/],
    ['submodule and worktree hooks', /Submodule and worktree hooks[^]*not\*\* protected/],
    ['TOCTOU and case-insensitive file systems', /TOCTOU[^]*case-insensitive file system/],
    ['TIOCSTI untested', /TIOCSTI\*\* [^]*untested/],
    ['non-root unverified', /Not run as non-root/],
    ['mark can be evaded', /The mark can be evaded[^]*env -i[^]*unset[^]*export FRAPTO_CHILD_MARK/],
    [
      'servers ignoring stdin EOF survive a SIGKILL',
      /ignores the end of its standard input survives a SIGKILL/,
    ],
    ['a double-forked daemon survives stop', /double-forks[^]*survives `stop\(\)`/],
    ['a mode change needs a restart', /a change needs a restart/],
    ['/opt/homebrew/bin', /`\/opt\/homebrew\/bin`/],
    ['key-shaped arguments are refused', /refuses an argument or value that looks like a\s*key/],
    [
      'an endless line ends only through the call timeout',
      /ends only through its \*\*call timeout\*\*/,
    ],
    ['backoff in real time', /back-off runs in real time/],
    ['tools join at turn boundaries', /join\s+the model's list at the next turn boundary/],
    ['a rejected call taints a resumed session', /rejected call taints a resumed session/],
    [
      'a compacted clean session is tainted after a resume',
      /a clean compacted session is\s+tainted after a resume/,
    ],
    ['the media ledger is in memory per process', /The ledger is in memory, per process/],
    ['cost limits are estimates', /The cost limits are estimates/],
    ['no media endpoints in relay-testkit', /no media endpoints/],
    ['the runCommand.test flake has no known cause', /the cause was never found/],
    ['ZWJ emoji', /ZWJ emoji/],
    ['no schema keyword allow-list', /no allow-list of schema keywords/],
    ['secrets straddling a cut', /straddles a cut/],
  ];
  for (const [name, re] of limits) {
    it(`says: ${name}`, () => {
      expect(flat).toMatch(re);
    });
  }
});

describe('every key in cli.toml docs exists in config.ts and the reverse', () => {
  const from = doc.indexOf('### `cli.toml`');
  const to = doc.indexOf('### `permissions.toml`');
  const section = doc.slice(from, to);
  const blocks = [...section.matchAll(/```toml\n([^]*?)```/g)].map((m) => m[1] as string);

  const leaves = (v: unknown, path: string, out: Set<string>): void => {
    const isTable = typeof v === 'object' && v !== null && !Array.isArray(v);
    const parts = path.split('.');
    const generic =
      parts[0] === 'mcp' && parts[1] === 'servers' && parts.length >= 3
        ? ['mcp', 'servers', '*', ...parts.slice(3)].join('.')
        : path;
    const stop =
      generic.startsWith('mcp.servers.*.') && SERVER_KEYS.has(generic.split('.')[3] as string);
    if (!isTable || stop) {
      out.add(generic);
      return;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      leaves(x, path === '' ? k : `${path}.${k}`, out);
    }
  };

  const documented = new Set<string>();
  for (const b of blocks) leaves(parse(b), '', documented);

  const accepted = new Set<string>();
  for (const p of KNOWN_PATHS) {
    // a table name is not a key of its own; `mcp.servers` is a table of tables
    if (!p.includes('.') && !['route', 'approval', 'language'].includes(p)) continue;
    if (p === 'mcp.servers') continue;
    accepted.add(p);
  }
  for (const k of SERVER_KEYS) accepted.add(`mcp.servers.*.${k}`);

  it('finds the example blocks', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(documented.size).toBeGreaterThan(40);
  });
  it('documents no key that config.ts does not accept', () => {
    expect([...documented].filter((k) => !accepted.has(k)).sort()).toEqual([]);
  });
  it('accepts no key that the docs do not show', () => {
    expect([...accepted].filter((k) => !documented.has(k)).sort()).toEqual([]);
  });
});
