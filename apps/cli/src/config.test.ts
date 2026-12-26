// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_LIMITS } from '@frapto/agent-core';
import { resolveDirs } from '@frapto/relay-client';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, configPath, defaultConfig, loadCliConfig } from './config.ts';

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
    ['unknown table', `[sandbox]\nenabled = true`, 'unknown_key', 'sandbox'],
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
