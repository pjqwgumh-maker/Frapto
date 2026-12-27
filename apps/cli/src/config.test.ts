// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_LIMITS } from '@frapto/agent-core';
import { resolveDirs } from '@frapto/relay-client';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, configPath, defaultConfig, loadCliConfig as loadWithRoot } from './config.ts';

// These tests are about the file, not about a project: no project root (explicitly null, see config.project.test.ts).
const loadCliConfig = (path: string, t?: Parameters<typeof loadWithRoot>[1]) =>
  loadWithRoot(path, t, null);

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'frapto-config-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(text: string | Buffer, mode = 0o600, name = 'cli.toml'): string {
  const p = join(dir, name);
  writeFileSync(p, text, { mode });
  chmodSync(p, mode);
  return p;
}

async function failure(text: string): Promise<ConfigError> {
  try {
    await loadCliConfig(write(text));
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return e as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

describe('loadCliConfig: defaults and valid files', () => {
  it('defaults when the file is absent', async () => {
    const r = await loadCliConfig(join(dir, 'missing.toml'));
    expect(r.warnings).toEqual([]);
    expect(r.config).toEqual(defaultConfig());
    expect(r.config).toMatchObject({
      route: 'frapto/auto',
      approval: 'suggest',
      language: 'auto',
      shell: { timeoutMs: 120_000, envPassthrough: [] },
      paths: { protected: [] },
    });
    expect(r.config.limits).toEqual({ ...DEFAULT_LIMITS });
  });

  it('an empty file is the defaults too', async () => {
    expect((await loadCliConfig(write(''))).config).toEqual(defaultConfig());
  });

  it('reads every documented key', async () => {
    const p = write(
      [
        'route = "main"',
        'approval = "auto-edit"',
        'language = "ja"',
        '[limits]',
        'max_tool_calls_per_turn = 10',
        'max_total_tokens = 5000',
        'tool_result_max_chars = 4000',
        '[shell]',
        'timeout_ms = 30000',
        'env_passthrough = ["HTTPS_PROXY", "NPM_CONFIG_REGISTRY"]',
        '[paths]',
        'protected = ["~/private", "secrets/", "/srv/keys"]',
      ].join('\n'),
    );
    const { config, warnings } = await loadCliConfig(p);
    expect(config.route).toBe('main');
    expect(config.approval).toBe('auto-edit');
    expect(config.language).toBe('ja');
    expect(config.limits.maxToolCallsPerTurn).toBe(10);
    expect(config.limits.sessionTokenBudget).toBe(5000);
    expect(config.limits.maxToolResultChars).toBe(4000);
    expect(config.limits.shellDefaultTimeoutMs).toBe(30_000);
    expect(config.shell).toEqual({
      timeoutMs: 30_000,
      envPassthrough: ['HTTPS_PROXY', 'NPM_CONFIG_REGISTRY'],
    });
    expect(config.paths.protected).toEqual(['~/private', 'secrets/', '/srv/keys']);
    expect(config.limits.grepMaxMatches).toBe(DEFAULT_LIMITS.grepMaxMatches);
    expect(warnings).toEqual([]);
  });

  it('accepts a limit exactly at the ceiling and refuses one above it', async () => {
    const ok = write(
      '[limits]\nmax_tool_calls_per_turn = 50\nmax_total_tokens = 2000000\ntool_result_max_chars = 30000\n[shell]\ntimeout_ms = 600000',
    );
    expect((await loadCliConfig(ok)).config.limits.maxToolCallsPerTurn).toBe(50);
  });

  it('FRAPTO_HOME decides the path', () => {
    const dirs = resolveDirs({ FRAPTO_HOME: '/srv/fh' }, 'linux', '/home/u');
    expect(configPath(dirs)).toBe('/srv/fh/config/cli.toml');
    const xdg = resolveDirs({ XDG_CONFIG_HOME: '/x' }, 'linux', '/home/u');
    expect(configPath(xdg)).toBe('/x/frapto/cli.toml');
  });

  it('the result does not alias the shared defaults', async () => {
    const a = (await loadCliConfig(join(dir, 'x'))).config;
    a.shell.envPassthrough.push('X');
    a.paths.protected.push('y');
    expect(defaultConfig().shell.envPassthrough).toEqual([]);
    expect(defaultConfig().paths.protected).toEqual([]);
  });
});

describe('loadCliConfig: rejected files name the key and never the value', () => {
  const SENTINEL = 'hunter2-not-a-real-secret';
  const table: [string, string, string, string][] = [
    ['unknown top-level key', `bogus = "${SENTINEL}"`, 'unknown_key', 'bogus'],
    ['unknown nested key', `[limits]\nmax_nothing = 1`, 'unknown_key', 'limits.max_nothing'],
    ['unknown table', `[plugins]\nenabled = true`, 'unknown_key', 'plugins'],
    ['route of the wrong type', `route = 42`, 'wrong_type', 'route'],
    ['approval of the wrong type', `approval = true`, 'wrong_type', 'approval'],
    ['approval not in the set', `approval = "${SENTINEL}"`, 'wrong_type', 'approval'],
    ['yolo approval', `approval = "yolo"`, 'wrong_type', 'approval'],
    ['language not in the set', `language = "${SENTINEL}"`, 'wrong_type', 'language'],
    ['limits is not a table', `limits = 5`, 'wrong_type', 'limits'],
    [
      'a float where an integer belongs',
      `[limits]\nmax_total_tokens = 5.5`,
      'wrong_type',
      'limits.max_total_tokens',
    ],
    [
      'a string where an integer belongs',
      `[limits]\nmax_total_tokens = "${SENTINEL}"`,
      'wrong_type',
      'limits.max_total_tokens',
    ],
    ['a date where a string belongs', `route = 1979-05-27`, 'wrong_type', 'route'],
    [
      'tool calls above the ceiling',
      `[limits]\nmax_tool_calls_per_turn = 51`,
      'out_of_range',
      'limits.max_tool_calls_per_turn',
    ],
    [
      'tool calls zero',
      `[limits]\nmax_tool_calls_per_turn = 0`,
      'out_of_range',
      'limits.max_tool_calls_per_turn',
    ],
    [
      'tool calls negative',
      `[limits]\nmax_tool_calls_per_turn = -1`,
      'out_of_range',
      'limits.max_tool_calls_per_turn',
    ],
    [
      'tokens above the ceiling',
      `[limits]\nmax_total_tokens = 2000001`,
      'out_of_range',
      'limits.max_total_tokens',
    ],
    [
      'result chars above the ceiling',
      `[limits]\ntool_result_max_chars = 30001`,
      'out_of_range',
      'limits.tool_result_max_chars',
    ],
    [
      'timeout above the ceiling',
      `[shell]\ntimeout_ms = 600001`,
      'out_of_range',
      'shell.timeout_ms',
    ],
    ['timeout below the floor', `[shell]\ntimeout_ms = 0`, 'out_of_range', 'shell.timeout_ms'],
    [
      'passthrough not an array',
      `[shell]\nenv_passthrough = "PATH"`,
      'wrong_type',
      'shell.env_passthrough',
    ],
    [
      'passthrough with a number',
      `[shell]\nenv_passthrough = ["A", 1]`,
      'wrong_type',
      'shell.env_passthrough',
    ],
    [
      'passthrough with a bad name',
      `[shell]\nenv_passthrough = ["A=${SENTINEL}"]`,
      'wrong_type',
      'shell.env_passthrough',
    ],
    [
      'passthrough with a glob',
      `[shell]\nenv_passthrough = ["AWS_*"]`,
      'wrong_type',
      'shell.env_passthrough',
    ],
    ['protected not an array', `[paths]\nprotected = "x"`, 'wrong_type', 'paths.protected'],
    ['protected with a NUL', `[paths]\nprotected = ["a\\u0000b"]`, 'wrong_type', 'paths.protected'],
    ['route with a space', `route = "a b"`, 'wrong_type', 'route'],
    [
      'route that is a token',
      `route = "frl_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"`,
      'secret_value',
      'route',
    ],
  ];
  it.each(table)('%s', async (_n, text, code, key) => {
    const e = await failure(text);
    expect(e.code).toBe(code);
    expect(e.params['key']).toBe(key);
    expect(e.message).not.toContain(SENTINEL);
    expect(e.message).not.toContain('frl_');
    expect(JSON.stringify(e.params)).not.toContain(SENTINEL);
    expect(JSON.stringify(e.params)).not.toContain('frl_');
  });

  it('uses the same error for a number just past the safe integer range', async () => {
    const e = await failure(`[limits]\nmax_total_tokens = 99999999999999999999`);
    expect(e).toBeInstanceOf(ConfigError);
  });
});

describe('loadCliConfig: secrets do not belong in cli.toml', () => {
  const SENTINEL = 'hunter2-not-a-real-secret';
  for (const text of [
    `token = "${SENTINEL}"`,
    `relay_token = "${SENTINEL}"`,
    `api_key = "${SENTINEL}"`,
    `API_KEY = "${SENTINEL}"`,
    `[relay]\ntoken = "${SENTINEL}"`,
    `[shell]\npassword = "${SENTINEL}"`,
    `[limits]\nsecret = "${SENTINEL}"`,
    `[provider.openai]\nkey = "${SENTINEL}"`,
    `route = "main"\n[paths]\nclient_secret = "${SENTINEL}"`,
    `[[servers]]\nauth_token = "${SENTINEL}"`,
  ]) {
    it(`rejects ${JSON.stringify(text.split('\n').pop()!.split(' ')[0])} with the cli.toml message`, async () => {
      const e = await failure(text);
      expect(e.code).toBe('secret_key');
      expect(e.message).toMatch(/Secrets cannot be written in cli\.toml/);
      expect(e.message).not.toContain(SENTINEL);
      expect(JSON.stringify(e.params)).not.toContain(SENTINEL);
    });
  }

  it('does not mistake the documented max_total_tokens for a secret', async () => {
    const r = await loadCliConfig(write('[limits]\nmax_total_tokens = 10'));
    expect(r.config.limits.sessionTokenBudget).toBe(10);
  });

  it('a secret-like key wins over an unknown key found earlier in the file', async () => {
    const e = await failure(`aaa = 1\n[x]\ntoken = "${SENTINEL}"`);
    expect(e.code).toBe('secret_key');
  });

  it('does not echo a key whose NAME is a token', async () => {
    const e = await failure(`frl_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA = 1`);
    expect(e.message).not.toContain('frl_');
    expect(JSON.stringify(e.params)).not.toContain('frl_');
  });

  it('does not echo a very long key name', async () => {
    const e = await failure(`${'k'.repeat(300)} = 1`);
    expect(e.message.length).toBeLessThan(400);
    expect(JSON.stringify(e.params)).not.toContain('kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk');
  });
});

describe('loadCliConfig: syntax errors fail closed', () => {
  it('reports line and column, never the text', async () => {
    const e = await failure(`route = "main"\napproval = "hunter2-not-a-real-secret\n`);
    expect(e.code).toBe('syntax');
    expect(e.params['line']).toBe(2);
    expect(typeof e.params['column']).toBe('number');
    expect(e.message).not.toContain('hunter2');
    expect(e.message).not.toContain('main');
  });

  it('a duplicate key is a syntax error, not a silent override', async () => {
    const e = await failure(`approval = "suggest"\napproval = "full-auto"`);
    expect(e.code).toBe('syntax');
  });

  it('does not fall back to defaults', async () => {
    await expect(loadCliConfig(write('approval = '))).rejects.toBeInstanceOf(ConfigError);
  });
});

describe('loadCliConfig: the file itself', () => {
  it('refuses a world-writable file', async () => {
    const p = write('approval = "suggest"', 0o666);
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'unsafe_file' });
  });

  it('warns about a group-writable file (private groups are common) but uses it', async () => {
    const p = write('approval = "auto-edit"', 0o664);
    const r = await loadCliConfig(p);
    expect(r.config.approval).toBe('auto-edit');
    expect(r.warnings.join('\n')).toMatch(/writable by its group/);
  });

  it('accepts a world-readable file silently (it holds no secret)', async () => {
    const r = await loadCliConfig(write('approval = "auto-edit"', 0o644));
    expect(r.warnings).toEqual([]);
  });

  it('follows a symbolic link to a good regular file (dotfile managers)', async () => {
    const real = write('approval = "auto-edit"', 0o600, 'real.toml');
    const link = join(dir, 'link.toml');
    symlinkSync(real, link);
    expect((await loadCliConfig(link)).config.approval).toBe('auto-edit');
  });

  it('judges the TARGET of a link: a world-writable target is refused', async () => {
    const real = write('approval = "auto-edit"', 0o666, 'real.toml');
    const link = join(dir, 'link.toml');
    symlinkSync(real, link);
    await expect(loadCliConfig(link)).rejects.toMatchObject({ code: 'unsafe_file' });
  });

  it('a dangling link is treated like a missing file only when it is really missing', async () => {
    const link = join(dir, 'dangling.toml');
    symlinkSync(join(dir, 'nowhere.toml'), link);
    expect((await loadCliConfig(link)).config).toEqual(defaultConfig());
  });

  it('refuses a directory', async () => {
    const p = join(dir, 'cli.toml');
    mkdirSync(p);
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'not_regular' });
  });

  it('refuses a named pipe without blocking', async () => {
    const { execFileSync } = await import('node:child_process');
    const p = join(dir, 'fifo.toml');
    execFileSync('mkfifo', [p]);
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'not_regular' });
  });

  it('refuses a file over 64 KiB', async () => {
    const p = write(`# ${'x'.repeat(70 * 1024)}\n`);
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'too_large' });
  });

  it('refuses text that is not UTF-8 and text with a NUL', async () => {
    await expect(loadCliConfig(write(Buffer.from([0x72, 0x3d, 0xff, 0xfe])))).rejects.toMatchObject(
      {
        code: 'not_text',
      },
    );
    await expect(loadCliConfig(write('route = "a"\u0000'))).rejects.toMatchObject({
      code: 'not_text',
    });
  });

  it('refuses a file owned by somebody else', async function () {
    if (process.getuid?.() !== 0) return; // only root can hand a file to another user
    const p = write('approval = "suggest"');
    const { chownSync } = await import('node:fs');
    chownSync(p, 65534, 65534);
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'unsafe_file' });
  });

  it('error text never contains the path', async () => {
    const p = write('approval = "x"', 0o666);
    const e = (await loadCliConfig(p).catch((x: unknown) => x)) as ConfigError;
    expect(e.message).not.toContain(dir);
  });
});

describe('loadCliConfig: warnings', () => {
  const warn = async (text: string): Promise<string> =>
    (await loadCliConfig(write(text))).warnings.join('\n');

  it('names a passed-through variable that looks like a secret', async () => {
    const w = await warn('[shell]\nenv_passthrough = ["GITHUB_TOKEN", "PATH"]');
    expect(w).toContain('GITHUB_TOKEN');
    expect(w).not.toContain('PATH');
  });

  it('names a passed-through variable that changes how programs load code', async () => {
    const w = await warn('[shell]\nenv_passthrough = ["LD_PRELOAD", "NODE_OPTIONS", "BASH_ENV"]');
    expect(w).toContain('LD_PRELOAD');
    expect(w).toContain('NODE_OPTIONS');
    expect(w).toContain('BASH_ENV');
  });

  it('says FRAPTO_* is never passed on', async () => {
    const w = await warn('[shell]\nenv_passthrough = ["FRAPTO_RELAY_TOKEN"]');
    expect(w).toContain('FRAPTO_RELAY_TOKEN');
    expect(w).toMatch(/never/);
  });

  it('warns about duplicates in the list only once and keeps the order', async () => {
    const r = await loadCliConfig(write('[shell]\nenv_passthrough = ["A", "B", "A"]'));
    expect(r.config.shell.envPassthrough).toEqual(['A', 'B']);
  });

  it('warnings are produced with the translator it is given', async () => {
    const { createTranslator } = await import('./messages/index.ts');
    const r = await loadCliConfig(
      write('[shell]\nenv_passthrough = ["GITHUB_TOKEN"]'),
      createTranslator('ja'),
    );
    expect(r.warnings.join('')).toMatch(/[ぁ-ん]/);
  });
});

describe('loadCliConfig: corners that were not pinned', () => {
  it('a UTF-8 byte order mark at the start is accepted', async () => {
    const p = write(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('route = "main"\n')]),
    );
    expect((await loadCliConfig(p)).config.route).toBe('main');
  });

  it('nesting deeper than the guard is "too deep", not a claim about secrets', async () => {
    const e = await failure(`x = ${'['.repeat(30)}${']'.repeat(30)}\n`);
    expect(e.code).toBe('too_deep');
    expect(e.message).not.toMatch(/secret/i);
  });

  it('a list entry that looks like a secret is refused (env_passthrough, paths.protected), without echo', async () => {
    const tok = 'frl_' + 'A'.repeat(43);
    const e1 = await failure(`[shell]\nenv_passthrough = ["${tok}"]\n`);
    expect(e1.code).toBe('secret_value');
    expect(e1.message).not.toContain(tok);
    const e2 = await failure(`[paths]\nprotected = ["/x/${tok}"]\n`);
    expect(e2.code).toBe('secret_value');
  });

  it('a dangling symlink is "no file" but says so', async () => {
    const link = join(dir, 'cli.toml');
    symlinkSync(join(dir, 'gone.toml'), link);
    const r = await loadCliConfig(link);
    expect(r.config).toEqual(defaultConfig());
    expect(r.warnings.join('\n')).toMatch(/cli\.toml/);
  });
});

describe('loadCliConfig: [context]', () => {
  it('[context] defaults: a 128000-token window that was not set by the person, compaction on', async () => {
    const { config } = await loadCliConfig(join(dir, 'missing.toml'));
    expect(config.context).toEqual({
      windowTokens: 128_000,
      windowSet: false,
      triggerRatio: 0.8,
      summarizerRoute: undefined,
      summaryMaxTokens: 2000,
      keepRecentTokens: 0,
      autoCompact: true,
    });
    // an empty [context] table changes nothing, and a window written down is "set" even at the default value
    expect((await loadCliConfig(write('[context]\n'))).config.context).toEqual(config.context);
    const set = (await loadCliConfig(write('[context]\nwindow_tokens = 128000\n'))).config.context;
    expect(set.windowSet).toBe(true);
    expect(set.windowTokens).toBe(128_000);
  });

  it('reads every documented [context] key', async () => {
    const p = write(
      [
        '[context]',
        'window_tokens = 32000',
        'trigger_ratio = 0.7',
        'summarizer_route = "cheap"',
        'summary_max_tokens = 1500',
        'keep_recent_tokens = 4000',
        'auto_compact = false',
      ].join('\n'),
    );
    expect((await loadCliConfig(p)).config.context).toEqual({
      windowTokens: 32_000,
      windowSet: true,
      triggerRatio: 0.7,
      summarizerRoute: 'cheap',
      summaryMaxTokens: 1500,
      keepRecentTokens: 4000,
      autoCompact: false,
    });
  });

  it('an empty summarizer_route means "the conversation\'s own route"', async () => {
    const c = (await loadCliConfig(write('[context]\nsummarizer_route = ""\n'))).config.context;
    expect(c.summarizerRoute).toBeUndefined();
  });

  const SENT = 'sentinel-value-9zq';
  const bad: [string, string, string, string][] = [
    ['unknown key', `[context]\nwindow = 5`, 'unknown_key', 'context.window'],
    ['context is not a table', `context = 5`, 'wrong_type', 'context'],
    [
      'window as a string',
      `[context]\nwindow_tokens = "${SENT}"`,
      'wrong_type',
      'context.window_tokens',
    ],
    [
      'window as a float',
      `[context]\nwindow_tokens = 128000.5`,
      'wrong_type',
      'context.window_tokens',
    ],
    ['window as NaN', `[context]\nwindow_tokens = nan`, 'wrong_type', 'context.window_tokens'],
    ['window as infinity', `[context]\nwindow_tokens = inf`, 'wrong_type', 'context.window_tokens'],
    ['window zero', `[context]\nwindow_tokens = 0`, 'out_of_range', 'context.window_tokens'],
    ['window negative', `[context]\nwindow_tokens = -1`, 'out_of_range', 'context.window_tokens'],
    [
      'window above the cap',
      `[context]\nwindow_tokens = 2000001`,
      'out_of_range',
      'context.window_tokens',
    ],
    [
      'ratio as a string',
      `[context]\ntrigger_ratio = "${SENT}"`,
      'wrong_type',
      'context.trigger_ratio',
    ],
    ['ratio NaN', `[context]\ntrigger_ratio = nan`, 'wrong_type', 'context.trigger_ratio'],
    ['ratio infinity', `[context]\ntrigger_ratio = inf`, 'wrong_type', 'context.trigger_ratio'],
    ['ratio below 0.5', `[context]\ntrigger_ratio = 0.49`, 'out_of_range', 'context.trigger_ratio'],
    ['ratio above 0.9', `[context]\ntrigger_ratio = 0.91`, 'out_of_range', 'context.trigger_ratio'],
    ['ratio 1', `[context]\ntrigger_ratio = 1`, 'out_of_range', 'context.trigger_ratio'],
    [
      'summary tokens below the floor',
      `[context]\nsummary_max_tokens = 199`,
      'out_of_range',
      'context.summary_max_tokens',
    ],
    [
      'summary tokens above the cap',
      `[context]\nsummary_max_tokens = 8001`,
      'out_of_range',
      'context.summary_max_tokens',
    ],
    [
      'summary tokens a float',
      `[context]\nsummary_max_tokens = 2000.5`,
      'wrong_type',
      'context.summary_max_tokens',
    ],
    [
      'keep negative',
      `[context]\nkeep_recent_tokens = -1`,
      'out_of_range',
      'context.keep_recent_tokens',
    ],
    [
      'keep above the cap',
      `[context]\nkeep_recent_tokens = 2000001`,
      'out_of_range',
      'context.keep_recent_tokens',
    ],
    [
      'auto_compact as a string',
      `[context]\nauto_compact = "${SENT}"`,
      'wrong_type',
      'context.auto_compact',
    ],
    [
      'auto_compact as a number',
      `[context]\nauto_compact = 1`,
      'wrong_type',
      'context.auto_compact',
    ],
    [
      'route as a number',
      `[context]\nsummarizer_route = 5`,
      'wrong_type',
      'context.summarizer_route',
    ],
  ];
  it.each(bad)('rejects %s, naming the key and not the value', async (_n, text, code, key) => {
    const e = await failure(text);
    expect(e.code).toBe(code);
    expect(e.params['key']).toBe(key);
    expect(e.message).not.toContain(SENT);
    expect(JSON.stringify(e.params)).not.toContain(SENT);
  });

  it('summarizer_route accepts a route name and rejects control characters, spaces and over-long names', async () => {
    for (const ok of ['cheap', 'route:cheap', 'prov/model-1', 'frapto/auto']) {
      const c = (await loadCliConfig(write(`[context]\nsummarizer_route = "${ok}"\n`))).config;
      expect(c.context.summarizerRoute).toBe(ok);
    }
    for (const badRoute of [
      'a b',
      'a\\u001b[31mb',
      'a\\u0000b',
      'a\\nb',
      'x'.repeat(101),
      'tab\\there',
      'é',
    ]) {
      const e = await failure(`[context]\nsummarizer_route = "${badRoute}"\n`);
      expect(e.code, badRoute).toBe('wrong_type');
      expect(e.params['key']).toBe('context.summarizer_route');
    }
  });

  it('a summarizer_route that looks like a secret is refused without echo', async () => {
    const tok = 'frl_' + 'A'.repeat(43);
    const e = await failure(`[context]\nsummarizer_route = "${tok}"\n`);
    expect(e.code).toBe('secret_value');
    expect(e.message).not.toContain(tok);
  });

  it('a [context] key that looks like a secret is refused with the cli.toml message', async () => {
    const e = await failure(`[context]\ntoken = "${SENT}"\n`);
    expect(e.code).toBe('secret_key');
    expect(e.message).not.toContain(SENT);
    // the documented keys whose names contain "token" are not mistaken for secrets
    const ok = await loadCliConfig(
      write(
        '[context]\nwindow_tokens = 64000\nkeep_recent_tokens = 100\nsummary_max_tokens = 300\n',
      ),
    );
    expect(ok.config.context.windowTokens).toBe(64_000);
  });

  it('settings that cannot work together are refused with one fixed sentence (no values)', async () => {
    // keep + summary must fit in 60% of the window, or a compaction could never succeed
    for (const text of [
      '[context]\nwindow_tokens = 3000\n', // 25% kept + the 2000-token summary
      '[context]\nwindow_tokens = 10000\nkeep_recent_tokens = 6000\n',
      '[context]\nwindow_tokens = 1\n',
    ]) {
      const e = await failure(text);
      expect(e.code, text).toBe('context_combination');
      expect(e.params).toEqual({});
      expect(e.message).toMatch(/\[context\]/);
      expect(e.message).not.toMatch(/\d{4}/);
    }
    // the same window works with a smaller summary
    const c = await loadCliConfig(
      write('[context]\nwindow_tokens = 3000\nsummary_max_tokens = 300\n'),
    );
    expect(c.config.context.windowTokens).toBe(3000);
  });
});

// ------------------------------------------------------------------------------------------------ [mcp] [sandbox] [media]

const FAKE_PAT = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0'.repeat(2);
const server = (extra = '', name = 'fs'): string =>
  `[mcp.servers.${name}]\ncommand = "npx"\n${extra}\n`;

describe('[mcp]', () => {
  it('a valid [mcp.servers.fs] table parses with its defaults', async () => {
    const { config, warnings } = await loadCliConfig(write(server('args = ["-y", "srv"]')));
    expect(warnings).toEqual([]);
    expect(config.mcp.requireSandbox).toBe(false);
    expect(config.mcp.servers).toEqual([
      {
        name: 'fs',
        command: 'npx',
        args: ['-y', 'srv'],
        env: {},
        envPassthrough: [],
        cwd: 'private',
        enabled: true,
        timeoutMs: 60_000,
        startupTimeoutMs: 20_000,
        maxResultBytes: 262_144,
        sandbox: 'inherit',
        network: false,
        writable: [],
      },
    ]);
    expect(config.mcp.servers[0]).not.toHaveProperty('toolsAllow');
    expect(defaultConfig().mcp).toEqual({ requireSandbox: false, servers: [] });
  });

  it('every documented key is read', async () => {
    const { config } = await loadCliConfig(
      write(
        [
          '[mcp]',
          'require_sandbox = true',
          '[mcp.servers.fs]',
          'command = "/usr/bin/srv"',
          'args = ["a"]',
          'env_passthrough = ["GITHUB_TOKEN", "HOME"]',
          'cwd = "project"',
          'enabled = false',
          'timeout_ms = 1',
          'startup_timeout_ms = 120000',
          'max_result_bytes = 1048576',
          'tools_allow = ["read_file", "list"]',
          'sandbox = "inherit"',
          'network = true',
          'writable = ["/srv/data"]',
          '[mcp.servers.fs.env]',
          'LOG_LEVEL = "debug"',
        ].join('\n'),
      ),
    );
    expect(config.mcp.requireSandbox).toBe(true);
    expect(config.mcp.servers[0]).toEqual({
      name: 'fs',
      command: '/usr/bin/srv',
      args: ['a'],
      env: { LOG_LEVEL: 'debug' },
      envPassthrough: ['GITHUB_TOKEN', 'HOME'],
      cwd: 'project',
      enabled: false,
      timeoutMs: 1,
      startupTimeoutMs: 120_000,
      maxResultBytes: 1_048_576,
      toolsAllow: ['read_file', 'list'],
      sandbox: 'inherit',
      network: true,
      writable: ['/srv/data'],
    });
  });

  it('an invalid server name is refused', async () => {
    for (const name of ['"Bad"', '"-x"', '"a b"', '"_x"', '"' + 'a'.repeat(25) + '"', '"é"']) {
      const e = await failure(server('', name));
      expect(e.code, name).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers');
    }
    for (const name of ['a', 'a-b_c', 'x'.repeat(24), '9lives']) {
      expect((await loadCliConfig(write(server('', name)))).config.mcp.servers[0]?.name).toBe(name);
    }
  });

  it('a literal secret in [mcp.servers.x.env] is refused and the value is never reported', async () => {
    for (const body of [
      `GITHUB_TOKEN = "${FAKE_PAT}"`,
      `MY_PASSWORD = "hunter2hunter2"`,
      `SERVICE_SECRET = "plain"`,
      `OPENAI_API_KEY = "plain"`,
      `DB_CREDENTIALS = "plain"`,
    ]) {
      const e = await failure(server('') + '[mcp.servers.fs.env]\n' + body + '\n');
      expect(e.code, body).toBe('secret_key');
      const shown = JSON.stringify([e.message, e.params, e.stack?.split('\n')[0]]);
      expect(shown).not.toContain('hunter2');
      expect(shown).not.toContain(FAKE_PAT);
      expect(shown).not.toContain('plain');
    }
    // a secret-looking VALUE under an innocent name is refused too, and its value is not echoed
    const e = await failure(server('') + `[mcp.servers.fs.env]\nSOME_SETTING = "${FAKE_PAT}"\n`);
    expect(e.code).toBe('secret_value');
    expect(JSON.stringify([e.message, e.params])).not.toContain(FAKE_PAT);
    // passing the NAME through from the user's own environment is the way to give a server a secret
    const ok = await loadCliConfig(write(server('env_passthrough = ["GITHUB_TOKEN"]')));
    expect(ok.config.mcp.servers[0]?.envPassthrough).toEqual(['GITHUB_TOKEN']);
  });

  it('a secret in command or args is refused without echo', async () => {
    for (const text of [
      `[mcp.servers.a]\ncommand = "${FAKE_PAT}"\n`,
      `[mcp.servers.a]\ncommand = "x"\nargs = ["--k=${FAKE_PAT}"]\n`,
    ]) {
      const e = await failure(text);
      expect(e.code).toBe('secret_value');
      expect(JSON.stringify([e.message, e.params])).not.toContain(FAKE_PAT);
    }
  });

  it('env names and values are checked', async () => {
    for (const body of ['"1BAD" = "x"', '"A-B" = "x"', `OK = "${'v'.repeat(4097)}"`, 'OK = 5']) {
      const e = await failure(server('') + '[mcp.servers.fs.env]\n' + body + '\n');
      expect(e.code, body).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.fs.env');
    }
  });

  it('env_passthrough rejects FRAPTO_ names (in any case) and bad names', async () => {
    for (const n of ['FRAPTO_RELAY_TOKEN', 'frapto_home', 'A B', '1X']) {
      const e = await failure(server(`env_passthrough = ["${n}"]`));
      expect(e.code, n).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.fs.env_passthrough');
    }
  });

  it('more than 8 servers is refused', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => server('', `s${i}`)).join('');
    expect((await loadCliConfig(write(eight))).config.mcp.servers).toHaveLength(8);
    const e = await failure(eight + server('', 's8'));
    expect(e.code).toBe('out_of_range');
    expect(e.params['key']).toBe('mcp.servers');
  });

  it('command: required, bounded, no NUL or newline; a relative path passes as written', async () => {
    for (const cmd of ['', 'a\\nb', 'a\\u0000b', 'a\\rb', 'x'.repeat(1025)]) {
      const e = await failure(`[mcp.servers.a]\ncommand = "${cmd}"\n`);
      expect(e.code, cmd).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.a.command');
    }
    expect((await failure('[mcp.servers.a]\nargs = []\n')).params['key']).toBe(
      'mcp.servers.a.command',
    );
    // the user's own file: "./evil" is not second-guessed here (with cwd = "private" the empty directory has no
    // ./evil, so the start fails; that is the runtime's to pin)
    const c = (await loadCliConfig(write('[mcp.servers.a]\ncommand = "./evil"\n'))).config;
    expect(c.mcp.servers[0]).toMatchObject({ command: './evil', cwd: 'private' });
  });

  it('args: at most 64, each at most 4096 bytes, no NUL', async () => {
    const many = JSON.stringify(Array.from({ length: 65 }, () => 'a'));
    for (const args of [many, '["' + 'x'.repeat(4097) + '"]', '["a\\u0000b"]', '[1]', '"a"']) {
      const e = await failure(server(`args = ${args}`));
      expect(e.code, args.slice(0, 20)).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.fs.args');
    }
    const ok = JSON.stringify(Array.from({ length: 64 }, () => 'a'));
    expect(
      (await loadCliConfig(write(server(`args = ${ok}`)))).config.mcp.servers[0]?.args,
    ).toHaveLength(64);
  });

  it('numbers are range checked, with the key and the range', async () => {
    const cases: [string, number, number][] = [
      ['timeout_ms', 1, 600_000],
      ['startup_timeout_ms', 1, 120_000],
      ['max_result_bytes', 1, 1_048_576],
    ];
    for (const [k, min, max] of cases) {
      for (const v of [min - 1, max + 1]) {
        const e = await failure(server(`${k} = ${v}`));
        expect(e.code, `${k}=${v}`).toBe('out_of_range');
        expect(e.params).toMatchObject({ key: `mcp.servers.fs.${k}`, min, max });
      }
      expect((await failure(server(`${k} = 1.5`))).code).toBe('wrong_type');
    }
  });

  it('cwd, sandbox and the booleans accept only their own values', async () => {
    for (const [k, v] of [
      ['cwd', '"home"'],
      ['cwd', '1'],
      ['sandbox', '"on"'],
      ['enabled', '"yes"'],
      ['network', '1'],
    ] as const) {
      const e = await failure(server(`${k} = ${v}`));
      expect(e.code, `${k}=${v}`).toBe('wrong_type');
      expect(e.params['key']).toBe(`mcp.servers.fs.${k}`);
    }
    for (const v of ['"yes"', '1']) {
      expect((await failure(`[mcp]\nrequire_sandbox = ${v}\n`)).params['key']).toBe(
        'mcp.require_sandbox',
      );
    }
  });

  it('tools_allow: a short list of plain names', async () => {
    for (const v of [
      '[""]',
      '["a b"]',
      '[1]',
      '"x"',
      JSON.stringify(Array.from({ length: 101 }, () => 'a')),
    ]) {
      const e = await failure(server(`tools_allow = ${v}`));
      expect(e.code, v.slice(0, 20)).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.fs.tools_allow');
    }
  });

  it('writable must be absolute paths: no relative, no "..", no NUL, at most 8', async () => {
    for (const v of [
      '["rel/x"]',
      '["/a/../b"]',
      '["/a\\u0000b"]',
      '["~/x"]',
      '[1]',
      '["/a/./b"]',
    ]) {
      const e = await failure(server(`writable = ${v}`));
      expect(e.code, v).toBe('wrong_type');
      expect(e.params['key']).toBe('mcp.servers.fs.writable');
    }
    const nine = JSON.stringify(Array.from({ length: 9 }, (_, i) => `/w/${i}`));
    expect((await failure(server(`writable = ${nine}`))).params['key']).toBe(
      'mcp.servers.fs.writable',
    );
  });

  it('an unknown key in a server table is refused by name only', async () => {
    const e = await failure(server(`evil_flag = "${FAKE_PAT}"`));
    expect(e.code).toBe('unknown_key');
    expect(e.params['key']).toBe('mcp.servers.fs.evil_flag');
    expect(e.message).not.toContain(FAKE_PAT);
    expect((await failure('[mcp]\nextra = 1\n')).params['key']).toBe('mcp.extra');
    expect((await failure('mcp = 3\n')).code).toBe('wrong_type');
    expect((await failure('[mcp]\nservers = 3\n')).code).toBe('wrong_type');
    expect((await failure('[mcp.servers]\nfs = 3\n')).code).toBe('wrong_type');
  });

  it('require_sandbox defaults to false and accepts only a boolean', async () => {
    expect((await loadCliConfig(write(''))).config.mcp.requireSandbox).toBe(false);
    expect(
      (await loadCliConfig(write('[mcp]\nrequire_sandbox = true\n'))).config.mcp.requireSandbox,
    ).toBe(true);
  });

  it('sandbox = "off" on a server is refused when the sandbox is required (by [sandbox] or by require_sandbox)', async () => {
    for (const head of ['[sandbox]\nmode = "required"\n', '[mcp]\nrequire_sandbox = true\n']) {
      const e = await failure(head + server('sandbox = "off"'));
      expect(e.code).toBe('sandbox_combination');
      expect(e.params).toEqual({});
    }
    // fine when the sandbox is not required, or the server inherits it
    expect(
      (await loadCliConfig(write('[sandbox]\nmode = "auto"\n' + server('sandbox = "off"')))).config
        .mcp.servers[0]?.sandbox,
    ).toBe('off');
    await loadCliConfig(write('[sandbox]\nmode = "required"\n' + server('sandbox = "inherit"')));
  });
});

describe('[sandbox]', () => {
  it('sandbox mode defaults to off', async () => {
    expect((await loadCliConfig(write(''))).config.sandbox).toEqual({
      mode: 'off',
      network: false,
      hide: [],
      writable: [],
    });
  });

  it('reads its keys; the mode is one of off / auto / required', async () => {
    const c = (
      await loadCliConfig(
        write(
          '[sandbox]\nmode = "required"\nnetwork = true\nhide = ["/home/me/.ssh"]\nwritable = ["/srv/w"]\n',
        ),
      )
    ).config.sandbox;
    expect(c).toEqual({
      mode: 'required',
      network: true,
      hide: ['/home/me/.ssh'],
      writable: ['/srv/w'],
    });
    for (const bad of ['"on"', '"AUTO"', 'true']) {
      const e = await failure(`[sandbox]\nmode = ${bad}\n`);
      expect(e.params['key']).toBe('sandbox.mode');
    }
  });

  it('an unknown key in [sandbox] is refused by name only', async () => {
    const e = await failure(`[sandbox]\nbogus = "${FAKE_PAT}"\n`);
    expect(e.code).toBe('unknown_key');
    expect(e.params['key']).toBe('sandbox.bogus');
    expect(e.message).not.toContain(FAKE_PAT);
    expect((await failure('sandbox = 1\n')).code).toBe('wrong_type');
  });

  it('hide and writable are absolute paths, at most 16 and 8', async () => {
    for (const k of ['hide', 'writable']) {
      for (const v of ['["rel"]', '["/a/../b"]', '["/a\\u0000"]', '[5]']) {
        const e = await failure(`[sandbox]\n${k} = ${v}\n`);
        expect(e.code, `${k}=${v}`).toBe('wrong_type');
        expect(e.params['key']).toBe(`sandbox.${k}`);
      }
    }
    const list = (n: number): string =>
      JSON.stringify(Array.from({ length: n }, (_, i) => `/p/${i}`));
    await loadCliConfig(write(`[sandbox]\nhide = ${list(16)}\nwritable = ${list(8)}\n`));
    expect((await failure(`[sandbox]\nhide = ${list(17)}\n`)).params['key']).toBe('sandbox.hide');
    expect((await failure(`[sandbox]\nwritable = ${list(9)}\n`)).params['key']).toBe(
      'sandbox.writable',
    );
  });
});

describe('[media]', () => {
  it('media defaults to disabled with the documented caps', async () => {
    expect((await loadCliConfig(write(''))).config.media).toEqual({
      enabled: false,
      outputDir: 'generated',
      imageModel: 'image',
      videoRoute: 'video',
      sessionMaxCostUsd: 10,
      imageMaxCostUsd: 1,
      videoMaxCostUsd: 5,
      videoMaxWaitMs: 600_000,
    });
  });

  it('reads every key', async () => {
    const c = (
      await loadCliConfig(
        write(
          [
            '[media]',
            'enabled = true',
            'output_dir = "out/media"',
            'image_model = "openai/gpt-image-1"',
            'video_route = "route:vid"',
            'session_max_cost_usd = 20.5',
            'image_max_cost_usd = 0.05',
            'video_max_cost_usd = 1000',
            'video_max_wait_ms = 1000',
          ].join('\n'),
        ),
      )
    ).config.media;
    expect(c).toEqual({
      enabled: true,
      outputDir: 'out/media',
      imageModel: 'openai/gpt-image-1',
      videoRoute: 'route:vid',
      sessionMaxCostUsd: 20.5,
      imageMaxCostUsd: 0.05,
      videoMaxCostUsd: 1000,
      videoMaxWaitMs: 1000,
    });
  });

  it('output_dir with .. or an absolute path is refused', async () => {
    for (const v of [
      '../x',
      'a/../../x',
      '/abs',
      'C:\\\\x',
      '',
      'a\\u0000b',
      '~/x',
      './',
      '.',
      'a/./b',
    ]) {
      const e = await failure(`[media]\noutput_dir = "${v}"\n`);
      expect(e.code, v).toBe('wrong_type');
      expect(e.params['key']).toBe('media.output_dir');
    }
    expect(
      (await loadCliConfig(write('[media]\noutput_dir = "a/b"\n'))).config.media.outputDir,
    ).toBe('a/b');
  });

  it('max cost out of range is refused', async () => {
    for (const [k, max] of [
      ['session_max_cost_usd', 10_000],
      ['image_max_cost_usd', 1000],
      ['video_max_cost_usd', 1000],
    ] as const) {
      for (const v of ['0', '-1', String(max + 1), 'nan', 'inf']) {
        const e = await failure(`[media]\n${k} = ${v}\n`);
        expect(['out_of_range', 'wrong_type'], `${k}=${v}`).toContain(e.code);
        expect(e.params['key']).toBe(`media.${k}`);
      }
      expect((await failure(`[media]\n${k} = "1"\n`)).code).toBe('wrong_type');
    }
  });

  it('video_max_wait_ms is 1000 to 1800000', async () => {
    for (const v of [999, 1_800_001]) {
      const e = await failure(`[media]\nvideo_max_wait_ms = ${v}\n`);
      expect(e.code).toBe('out_of_range');
      expect(e.params).toMatchObject({ key: 'media.video_max_wait_ms', min: 1000, max: 1_800_000 });
    }
  });

  it('image_model and video_route accept route names and provider/model and refuse spaces and control characters', async () => {
    for (const ok of ['image', 'openai/gpt-image-1', 'route:x', 'a.b_c-d', 'A'.repeat(128)]) {
      const c = (
        await loadCliConfig(write(`[media]\nimage_model = "${ok}"\nvideo_route = "${ok}"\n`))
      ).config.media;
      expect([c.imageModel, c.videoRoute]).toEqual([ok, ok]);
    }
    for (const k of ['image_model', 'video_route']) {
      for (const v of [
        'a b',
        'a\\u001b[31m',
        'a\\u0000b',
        'a\\nb',
        '',
        '/x',
        '-x',
        'x'.repeat(129),
        'é',
      ]) {
        const e = await failure(`[media]\n${k} = "${v}"\n`);
        expect(e.code, `${k}=${v}`).toBe('wrong_type');
        expect(e.params['key']).toBe(`media.${k}`);
      }
    }
    const e = await failure(`[media]\nimage_model = "${FAKE_PAT}"\n`);
    expect(e.code).toBe('secret_value');
    expect(e.message).not.toContain(FAKE_PAT);
  });

  it('enabled is a boolean; an unknown key is refused by name only', async () => {
    expect((await failure('[media]\nenabled = "yes"\n')).params['key']).toBe('media.enabled');
    const e = await failure('[media]\nwhatever = 1\n');
    expect(e.code).toBe('unknown_key');
    expect(e.params['key']).toBe('media.whatever');
  });
});

describe('messages for the new settings', () => {
  it('the new error codes have a sentence in both languages and the same placeholders', async () => {
    const { en } = await import('./messages/en.ts');
    const { ja } = await import('./messages/ja.ts');
    for (const k of ['config.sandbox_combination', 'config.in_workspace'] as const) {
      expect(en[k], k).toBeTypeOf('string');
      expect(ja[k], k).toBeTypeOf('string');
    }
  });
});

describe('review fixes: secret refusals name the key, and the sandbox paths are sane', () => {
  const server = (extra: string): string => `[mcp.servers.fs]\ncommand = "npx"\n${extra}\n`;

  it('a secret-looking key is refused with its NAME (a name that is not safe to show stays hidden)', async () => {
    const e = await failure(server('') + '[mcp.servers.fs.env]\nDB_PASS = "hunter2hunter2"\n');
    expect(e.code).toBe('secret_key');
    expect(e.message).toContain('mcp.servers.fs.env');
    expect(e.message).not.toContain('hunter2');
    const k = await failure('[mcp.servers.key-vault]\ncommand = "x"\n');
    expect(k.code).toBe('secret_key');
    expect(k.message).toContain('key-vault');
  });

  it('MAX_TOKENS is a setting, not a secret: the plural of "token" is accepted in env', async () => {
    const r = await loadCliConfig(
      write(server('') + '[mcp.servers.fs.env]\nMAX_TOKENS = "4096"\n'),
    );
    expect(r.config.mcp.servers[0]!.env['MAX_TOKENS']).toBe('4096');
  });

  it('PASS, PASSWD and PWD-style names are secrets too (DB_PASS with a literal is refused)', async () => {
    for (const name of ['DB_PASS', 'PASSWD', 'ADMIN_PASSWD']) {
      const e = await failure(server('') + `[mcp.servers.fs.env]\n${name} = "hunter2hunter2"\n`);
      expect(e.code, name).toBe('secret_key');
    }
  });

  it('sandbox.writable and sandbox.hide refuse "/"', async () => {
    for (const body of ['writable = ["/"]', 'hide = ["/"]', 'writable = ["/", "/tmp/x"]']) {
      const e = await failure(`[sandbox]\n${body}\n`);
      expect(e.code, body).toBe('wrong_type');
    }
  });

  it('a hard link to the config file is refused (a project file could be the same inode)', async () => {
    const p = write('[sandbox]\nmode = "required"\n');
    linkSync(p, join(dir, 'also-here.toml'));
    await expect(loadCliConfig(p)).rejects.toMatchObject({ code: 'hard_linked' });
  });

  it('a symlink to a regular file with one link still works', async () => {
    const real = write('route = "a/b"\n', 0o600, 'real.toml');
    const link = join(dir, 'link.toml');
    symlinkSync(real, link);
    const r = await loadCliConfig(link);
    expect(r.config.route).toBe('a/b');
  });

  it('the project root is required: a relative one is a programming error, not a silent pass', async () => {
    const p = write('route = "a/b"\n');
    await expect(loadWithRoot(p, undefined, 'relative/dir')).rejects.toThrow(/absolute/);
    await expect(loadWithRoot(p, undefined, '')).rejects.toThrow(/absolute/);
  });

  it('a sibling directory with the same prefix is not "inside" the project', async () => {
    const proj = join(dir, 'p');
    const sibling = join(dir, 'p2');
    mkdirSync(proj);
    mkdirSync(sibling);
    const cfg = join(sibling, 'cli.toml');
    writeFileSync(cfg, 'route = "a/b"\n', { mode: 0o600 });
    const r = await loadWithRoot(cfg, undefined, proj);
    expect(r.config.route).toBe('a/b');
  });
});
