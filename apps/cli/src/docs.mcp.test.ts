// SPDX-License-Identifier: Apache-2.0
// docs/cli.md must state the limits of the sandbox, MCP and generated media, and its cli.toml keys must be the keys
// config.ts accepts (both directions). The phrases are pinned on purpose: dropping a limit from the text fails here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { defaultConfig, KNOWN_PATHS, SERVER_KEYS } from './config.ts';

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

  // Each pin is ONE sentence (a literal piece of it, or a regex that cannot leave its sentence: no `[^]*`), so that
  // flipping that sentence turns the test red even when the same words occur elsewhere.
  const limits: [string, string | RegExp][] = [
    [
      'MCP tools always ask, also in full-auto',
      'MCP tools are always confirmed, and not even `full-auto` makes them automatic.',
    ],
    ['every MCP call asks', '- **Every MCP call asks.**'],
    ['an MCP call is refused under -p', 'With no one to ask (`-p`) a call is refused'],
    ['a project cannot add a server', '**A project file cannot add a server**'],
    ['no HTTP MCP', 'HTTP (streamable HTTP, SSE) MCP servers are not supported'],
    ['image input unsupported', '**Image input is not supported**'],
    ['the sandbox is off by default', 'It is **off by default**.'],
    [
      'the sandbox never changes what is allowed or asked',
      'it never changes what the engine allows or asks',
    ],
    [
      'required never falls back',
      '- **`required`** never falls back: with no working sandbox `run_command` refuses and no MCP server is started.',
    ],
    ['"none" when no sandbox works', 'otherwise it shows **none** with a reason'],
    ['the self-test uses stand-in directories', 'a temporary stand-in for the project'],
    [
      'verified platform is only Linux root bubblewrap 0.9.0',
      '**Platforms.** Verified: Linux, as root, with bubblewrap 0.9.0, nothing else.',
    ],
    [
      'non-root, macOS, Windows are UNVERIFIED',
      /\*\*UNVERIFIED:\*\* a non-root user[^.]{0,200}macOS[^.]{0,200}Windows \(no sandbox/,
    ],
    ['deny list, not an enumeration', '**It is a deny list, not an enumeration.**'],
    ['servers are not limited in CPU and memory', '**CPU and memory of a server are not limited**'],
    [
      'sweepOrphans is Linux only',
      'can ask `sweepOrphans` to clean up (Linux only, by the mark described below)',
    ],
    [
      'a server without the sandbox has full rights',
      '**A server runs without the sandbox, with your full rights and your network, whenever the sandbox is off or not available**',
    ],
    [
      'servers are stopped on every exit path',
      'They are stopped on every exit path the CLI handles (end of input, `/exit`, SIGINT, SIGTERM, SIGHUP).',
    ],
    [
      'servers get their own directory, Frapto directories hidden',
      "Frapto's other directories are hidden from it.",
    ],
    [
      'network = true for npx and HTTP API servers',
      /A server that needs the network \(one started with `npx`, or one that calls an HTTP API\) needs `network = true`/,
    ],
    [
      '[mcp] require_sandbox refuses to start servers',
      '`[mcp] require_sandbox = true` refuses to start any server in that case.',
    ],
    [
      'FRAPTO_CHILD_MARK is the one FRAPTO_* a server gets',
      '`FRAPTO_*` is never passed from your environment (only the cleanup mark `FRAPTO_CHILD_MARK` is added by the CLI)',
    ],
    [
      'FRAPTO_CHILD_MARK is the one FRAPTO_* a command gets',
      'the one `FRAPTO_*` a command can see is the cleanup mark',
    ],
    [
      'key-shaped arguments are refused',
      '`cli.toml` refuses an argument or value that looks like a key',
    ],
    [
      'relay running total is daily_budget_usd, CLI has session_max_cost_usd',
      "`daily_budget_usd`, which is off by default (0 = unlimited); the CLI's own limit is `session_max_cost_usd`",
    ],
    [
      'media tools are off by default',
      '#### `[media]`: image and video generation (off by default)',
    ],
    [
      'every media call asks',
      'Every call asks you, in every approval mode, and "always allow" is never offered.',
    ],
    [
      'absent protected paths can be created',
      'A protected path that does **not exist yet** cannot be protected: a command can create it.',
    ],
    [
      '.git new entries and FRAPTO.md writable',
      /\*\*inside `\.git\/`\*\*[^]{0,300}\*\*`FRAPTO\.md`\*\*[^]{0,200}are writable in the sandbox/,
    ],
    ['abstract sockets', '**abstract** unix sockets are not isolated'],
    ['unix sockets outside /run and /tmp', 'outside `/run` and `/tmp`'],
    ['/etc readable', '`/etc` stays readable'],
    ['no rlimits', '**No limits on CPU, memory, processes or disk**'],
    [
      'submodule and worktree hooks',
      /\*\*Submodule and worktree hooks\*\*[^]{0,300}are \*\*not\*\* protected/,
    ],
    [
      'TOCTOU and case-insensitive file systems',
      /\(TOCTOU\) is narrowed, not closed; on a case-insensitive file system/,
    ],
    ['TIOCSTI untested', '**TIOCSTI** (a command pushing keys into your terminal) is **untested**'],
    ['non-root unverified', '**Not run as non-root**'],
    [
      'mark can be evaded',
      /\*\*The mark can be evaded\.\*\*[^]{0,100}`env -i`, `unset` or `export FRAPTO_CHILD_MARK=x`/,
    ],
    [
      'servers ignoring stdin EOF survive a SIGKILL',
      '**A server that ignores the end of its standard input survives a SIGKILL of the CLI**',
    ],
    [
      'a double-forked daemon survives stop',
      'A program that double-forks out of its process group and session (a daemon) also survives `stop()` and a timeout.',
    ],
    ['a mode change needs a restart', '**a change needs a restart**'],
    ['/opt/homebrew/bin', '- **`/opt/homebrew/bin`**:'],
    [
      'an endless line ends only through the call timeout',
      'the call it belongs to ends only through its **call timeout**',
    ],
    ['backoff in real time', '**Reconnect back-off runs in real time**'],
    ['tools join at turn boundaries', "join the model's list at the next turn boundary"],
    [
      'a rejected call taints a resumed session',
      '(a rejected call taints a resumed session although nothing was read)',
    ],
    [
      'a compacted clean session is tainted after a resume',
      '(a clean compacted session is tainted after a resume)',
    ],
    ['the media ledger is in memory per process', '**The ledger is in memory, per process.**'],
    ['cost limits are estimates', '**The cost limits are estimates.**'],
    ['no media endpoints in relay-testkit', 'has **no media endpoints**'],
    ['the runCommand.test flake has no known cause', '**the cause was never found**'],
    ['ZWJ emoji', '**ZWJ emoji sequence**'],
    ['no schema keyword allow-list', '- **There is no allow-list of schema keywords**:'],
    [
      'secrets straddling a cut',
      '**A registered secret longer than about 1 KB that straddles a cut**',
    ],
  ];
  for (const [name, pin] of limits) {
    it(`says: ${name}`, () => {
      if (typeof pin === 'string') expect(flat, pin).toContain(pin);
      else expect(flat).toMatch(pin);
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

  it('the example blocks show the real defaults where they claim to (not a flipped one)', () => {
    const merged: Record<string, unknown> = {};
    for (const b of blocks) {
      const t = parse(b) as Record<string, unknown>;
      for (const [k, v] of Object.entries(t)) {
        merged[k] =
          typeof v === 'object' && v !== null && !Array.isArray(v)
            ? { ...(merged[k] as object), ...v }
            : v;
      }
    }
    const d = defaultConfig();
    const at = (o: unknown, path: string): unknown =>
      path.split('.').reduce((x, k) => (x as Record<string, unknown>)[k], o);
    const expected: [string, unknown][] = [
      ['route', d.route],
      ['approval', d.approval],
      ['language', d.language],
      ['sandbox.mode', d.sandbox.mode],
      ['sandbox.network', d.sandbox.network],
      ['mcp.require_sandbox', d.mcp.requireSandbox],
      ['media.enabled', d.media.enabled],
      ['media.output_dir', d.media.outputDir],
      ['media.image_model', d.media.imageModel],
      ['media.video_route', d.media.videoRoute],
      ['media.image_max_cost_usd', d.media.imageMaxCostUsd],
      ['media.video_max_cost_usd', d.media.videoMaxCostUsd],
      ['media.session_max_cost_usd', d.media.sessionMaxCostUsd],
      ['media.video_max_wait_ms', d.media.videoMaxWaitMs],
      ['app_server.allow_trust_grant', d.appServer.allowTrustGrant],
      // the defaults of one server (readServer in config.ts); the e2e suite pins them in behaviour
      ['mcp.servers.files.cwd', 'private'],
      ['mcp.servers.files.enabled', true],
      ['mcp.servers.files.timeout_ms', 60_000],
      ['mcp.servers.files.startup_timeout_ms', 20_000],
      ['mcp.servers.files.max_result_bytes', 262_144],
      ['mcp.servers.files.sandbox', 'inherit'],
      ['mcp.servers.files.network', false],
    ];
    for (const [k, v] of expected) expect(at(merged, k), k).toEqual(v);
  });
});
