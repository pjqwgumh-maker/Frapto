// SPDX-License-Identifier: Apache-2.0
//
// cli.toml: the user's own settings, from the user configuration directory only. A file inside the project is NEVER
// read (a repository is not the user: it could set approval = "full-auto" or pass the environment to commands).
//
// Fail closed: a file that cannot be read, is not safe, does not parse or holds anything unknown is an ERROR, not
// a fallback to defaults (a typo in a safety setting must not silently turn into the default). Errors name the key
// and never the value, and never the text of the file (smol-toml's own messages quote it).
//
// Secrets do not belong here: a key that looks like a token / key / secret / password is refused before anything
// else, without echoing its value (the relay token comes from relay.json or the environment).
import {
  DEFAULT_LIMITS,
  DEFAULT_WINDOW_TOKENS,
  SHELL_MAX_TIMEOUT_MS,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOOL_RESULT_CHARS,
  SESSION_TOKEN_BUDGET,
  createRedactor,
  defaultContextSettings,
  isApprovalMode,
  type ApprovalMode,
  type ContextSettings,
  type Limits,
} from '@frapto/agent-core';
import { dirFile, type Dirs } from '@frapto/relay-client';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { parse } from 'smol-toml';
import { en } from './messages/en.ts';
import { createTranslator, format, type Params, type Translator } from './messages/index.ts';

export const MAX_CONFIG_BYTES = 64 * 1024;

/** The `[context]` table: what compaction needs to know that the relay does not tell (see docs/cli.md). */
export interface ContextConfig {
  /** The model's context window, in tokens. A manual setting: the relay has no per-route window to ask for. */
  windowTokens: number;
  /** False: the person did not write `window_tokens`, so this is the built-in guess (said so wherever it matters). */
  windowSet: boolean;
  triggerRatio: number;
  /** undefined: the summary is made on the conversation's own route. */
  summarizerRoute: string | undefined;
  summaryMaxTokens: number;
  /** 0: a quarter of the window. */
  keepRecentTokens: number;
  autoCompact: boolean;
}

/** The largest window that can be set (agent-core's own check is the same number). */
export const MAX_WINDOW_TOKENS = 2_000_000;

export interface CliConfig {
  route: string;
  approval: ApprovalMode;
  language: 'auto' | 'ja' | 'en';
  limits: Limits;
  shell: { timeoutMs: number; envPassthrough: string[] };
  paths: { protected: string[] };
  context: ContextConfig;
  /**
   * The app-server (`frapto app-server`). Read from the person's own file only: a project has no way to set it.
   * `allowTrustGrant`: the client may record trust in a project's files (`trust.grant`). Off unless written here,
   * because a local client could otherwise trust a hostile project's permission rules without the person's say.
   */
  appServer: { allowTrustGrant: boolean };
}

export type ConfigErrorCode =
  | 'syntax'
  | 'unknown_key'
  | 'secret_key'
  | 'wrong_type'
  | 'out_of_range'
  | 'secret_value'
  | 'unsafe_file'
  | 'not_regular'
  | 'too_large'
  | 'not_text'
  | 'io'
  | 'too_deep'
  | 'user_rules'
  | 'bad_env_dir'
  | 'dir_in_workspace'
  | 'context_combination';

/** `params` hold key names, line numbers and numbers only: never a value and never a path. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly params: Params;
  constructor(code: ConfigErrorCode, params: Params = {}) {
    super(format(en[configKey(code, params)], params));
    this.name = 'ConfigError';
    this.code = code;
    this.params = params;
  }
}

export function configKey(code: ConfigErrorCode, params: Params): keyof typeof en {
  if (code === 'unknown_key' && params['key'] === undefined) return 'config.unknown_key_plain';
  return `config.${code}`;
}

export function defaultConfig(): CliConfig {
  return {
    route: 'frapto/auto',
    approval: 'suggest',
    language: 'auto',
    limits: { ...DEFAULT_LIMITS },
    shell: { timeoutMs: DEFAULT_LIMITS.shellDefaultTimeoutMs, envPassthrough: [] },
    paths: { protected: [] },
    context: {
      windowTokens: DEFAULT_WINDOW_TOKENS,
      windowSet: false,
      triggerRatio: 0.8,
      summarizerRoute: undefined,
      summaryMaxTokens: 2000,
      keepRecentTokens: 0,
      autoCompact: true,
    },
    appServer: { allowTrustGrant: false },
  };
}

export const configPath = (dirs: Dirs): string =>
  dirFile(dirs.config, 'cli.toml', process.platform);

// ------------------------------------------------------------------------------------------------ the file

const POSIX = process.platform !== 'win32';

async function readConfigFile(
  path: string,
): Promise<{ text: string; groupWritable: boolean } | 'dangling' | undefined> {
  let fh;
  try {
    // follows a symbolic link (dotfile managers use them); the checks below are on what it points to, on the open file
    fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // a link to nowhere is not "no file": the settings that make things stricter would vanish without a word
      const dangling = await lstat(path)
        .then((st) => st.isSymbolicLink())
        .catch(() => false);
      return dangling ? 'dangling' : undefined;
    }
    throw new ConfigError('io');
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new ConfigError('not_regular');
    if (st.size > MAX_CONFIG_BYTES)
      throw new ConfigError('too_large', { limit: MAX_CONFIG_BYTES / 1024 });
    let groupWritable = false;
    if (POSIX) {
      const me = process.getuid?.();
      if (me !== undefined && st.uid !== me) throw new ConfigError('unsafe_file');
      if ((st.mode & 0o002) !== 0) throw new ConfigError('unsafe_file');
      groupWritable = (st.mode & 0o020) !== 0;
    }
    const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n > MAX_CONFIG_BYTES)
      throw new ConfigError('too_large', { limit: MAX_CONFIG_BYTES / 1024 });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
    } catch {
      throw new ConfigError('not_text');
    }
    if (text.includes('\0')) throw new ConfigError('not_text');
    return { text, groupWritable };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError('io');
  } finally {
    await fh.close().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------------------ validation

type Table = Record<string, unknown>;
const isTable = (v: unknown): v is Table =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

const SECRET_KEY =
  /(token|secret|passw|credential|bearer|api[-_]?key|(^|[-_])key($|[-_])|(^|[-_])auth($|[-_]))/i;

const KNOWN_TOP = new Set([
  'route',
  'approval',
  'language',
  'limits',
  'shell',
  'paths',
  'context',
  'app_server',
]);
const KNOWN_NESTED: Record<string, Set<string>> = {
  limits: new Set(['max_tool_calls_per_turn', 'max_total_tokens', 'tool_result_max_chars']),
  shell: new Set(['timeout_ms', 'env_passthrough']),
  paths: new Set(['protected']),
  app_server: new Set(['allow_trust_grant']),
  context: new Set([
    'window_tokens',
    'trigger_ratio',
    'summarizer_route',
    'summary_max_tokens',
    'keep_recent_tokens',
    'auto_compact',
  ]),
};
const KNOWN_PATHS = new Set([
  ...KNOWN_TOP,
  ...Object.entries(KNOWN_NESTED).flatMap(([t, ks]) => [...ks].map((k) => `${t}.${k}`)),
]);

/** Pass 1: any key of any depth (arrays of tables included) that looks like a secret and is not a documented key. */
function findSecretKey(v: unknown, prefix: string, depth: number): boolean {
  if (depth > 16) throw new ConfigError('too_deep'); // absurdly deep: refuse rather than recurse
  if (Array.isArray(v)) return v.some((x) => findSecretKey(x, prefix, depth + 1));
  if (!isTable(v)) return false;
  for (const k of Object.keys(v)) {
    const path = prefix === '' ? k : `${prefix}.${k}`;
    if (!KNOWN_PATHS.has(path) && SECRET_KEY.test(k)) return true;
    if (findSecretKey(v[k], path, depth + 1)) return true;
  }
  return false;
}

function shownKey(path: string, redact: (s: string) => string): string | undefined {
  return path.length <= 40 && /^[A-Za-z0-9_.-]+$/.test(path) && redact(path) === path
    ? path
    : undefined;
}

const DANGEROUS_ENV =
  /^(LD_|DYLD_)|^(BASH_ENV|ENV|NODE_OPTIONS|PYTHONSTARTUP|PROMPT_COMMAND|PERL5OPT|RUBYOPT)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const LANGUAGES = ['auto', 'ja', 'en'] as const;

export async function loadCliConfig(
  path: string,
  t: Translator = createTranslator('en'),
): Promise<{ config: CliConfig; warnings: string[] }> {
  const redact = createRedactor([]);
  const config = defaultConfig();
  const warnings: string[] = [];
  const file = await readConfigFile(path);
  if (file === undefined) return { config, warnings };
  if (file === 'dangling') return { config, warnings: [t('config.dangling')] };
  if (file.groupWritable) warnings.push(t('config.group_writable'));

  let doc: unknown;
  try {
    doc = parse(file.text);
  } catch (e) {
    const err = e as { line?: unknown; column?: unknown };
    // only the position: the message and the code excerpt of a TomlError quote the file
    throw new ConfigError('syntax', {
      line: typeof err.line === 'number' ? err.line : 0,
      column: typeof err.column === 'number' ? err.column : 0,
    });
  }
  if (!isTable(doc)) throw new ConfigError('syntax', { line: 0, column: 0 });

  // pass 1: secrets
  if (findSecretKey(doc, '', 0)) throw new ConfigError('secret_key');

  // pass 2: unknown keys
  for (const k of Object.keys(doc)) {
    if (!KNOWN_TOP.has(k)) throw unknown(k, redact);
    const nested = KNOWN_NESTED[k];
    const v = doc[k];
    if (nested !== undefined) {
      if (!isTable(v)) throw new ConfigError('wrong_type', { key: k });
      for (const kk of Object.keys(v)) if (!nested.has(kk)) throw unknown(`${k}.${kk}`, redact);
    }
  }

  // pass 3: types and ranges
  const str = (key: string, v: unknown): string => {
    if (typeof v !== 'string') throw new ConfigError('wrong_type', { key });
    return v;
  };
  const int = (key: string, v: unknown, min: number, max: number): number => {
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new ConfigError('wrong_type', { key });
    if (v < min || v > max) throw new ConfigError('out_of_range', { key, min, max });
    return v;
  };
  const ratio = (key: string, v: unknown, min: number, max: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new ConfigError('wrong_type', { key });
    if (v < min || v > max) throw new ConfigError('out_of_range', { key, min, max });
    return v;
  };
  const list = (key: string, v: unknown, ok: (s: string) => boolean): string[] => {
    if (!Array.isArray(v) || v.length > 100) throw new ConfigError('wrong_type', { key });
    const out: string[] = [];
    for (const x of v) {
      if (typeof x !== 'string' || !ok(x)) throw new ConfigError('wrong_type', { key });
      if (redact(x) !== x) throw new ConfigError('secret_value', { key });
      out.push(x);
    }
    return out;
  };

  if (doc['route'] !== undefined) {
    const r = str('route', doc['route']);
    if (!/^[\x21-\x7e]{1,100}$/.test(r)) throw new ConfigError('wrong_type', { key: 'route' });
    if (redact(r) !== r) throw new ConfigError('secret_value', { key: 'route' });
    config.route = r;
  }
  if (doc['approval'] !== undefined) {
    const a = str('approval', doc['approval']);
    if (!isApprovalMode(a)) throw new ConfigError('wrong_type', { key: 'approval' });
    config.approval = a;
  }
  if (doc['language'] !== undefined) {
    const l = str('language', doc['language']);
    if (!(LANGUAGES as readonly string[]).includes(l))
      throw new ConfigError('wrong_type', { key: 'language' });
    config.language = l as CliConfig['language'];
  }
  const limits = doc['limits'] as Table | undefined;
  if (limits !== undefined) {
    if (limits['max_tool_calls_per_turn'] !== undefined) {
      config.limits.maxToolCallsPerTurn = int(
        'limits.max_tool_calls_per_turn',
        limits['max_tool_calls_per_turn'],
        1,
        MAX_TOOL_CALLS_PER_TURN,
      );
    }
    if (limits['max_total_tokens'] !== undefined) {
      config.limits.sessionTokenBudget = int(
        'limits.max_total_tokens',
        limits['max_total_tokens'],
        1,
        SESSION_TOKEN_BUDGET,
      );
    }
    if (limits['tool_result_max_chars'] !== undefined) {
      config.limits.maxToolResultChars = int(
        'limits.tool_result_max_chars',
        limits['tool_result_max_chars'],
        500,
        MAX_TOOL_RESULT_CHARS,
      );
    }
  }
  const shell = doc['shell'] as Table | undefined;
  if (shell !== undefined) {
    if (shell['timeout_ms'] !== undefined) {
      const ms = int('shell.timeout_ms', shell['timeout_ms'], 1000, SHELL_MAX_TIMEOUT_MS);
      config.shell.timeoutMs = ms;
      config.limits.shellDefaultTimeoutMs = ms;
    }
    if (shell['env_passthrough'] !== undefined) {
      const names = [
        ...new Set(
          list('shell.env_passthrough', shell['env_passthrough'], (s) => ENV_NAME.test(s)),
        ),
      ];
      for (const name of names) {
        if (name.toUpperCase().startsWith('FRAPTO_')) {
          warnings.push(t('config.passthrough_frapto', { name }));
        } else {
          config.shell.envPassthrough.push(name);
          if (DANGEROUS_ENV.test(name.toUpperCase()))
            warnings.push(t('config.passthrough_dangerous', { name }));
          else if (SECRET_KEY.test(name)) warnings.push(t('config.passthrough_secret', { name }));
        }
      }
    }
  }
  const paths = doc['paths'] as Table | undefined;
  if (paths !== undefined && paths['protected'] !== undefined) {
    config.paths.protected = list(
      'paths.protected',
      paths['protected'],
      (s) => s.length > 0 && s.length <= 4096 && !s.includes('\0'),
    );
  }
  const appServer = doc['app_server'] as Table | undefined;
  if (appServer !== undefined && appServer['allow_trust_grant'] !== undefined) {
    if (typeof appServer['allow_trust_grant'] !== 'boolean')
      throw new ConfigError('wrong_type', { key: 'app_server.allow_trust_grant' });
    config.appServer.allowTrustGrant = appServer['allow_trust_grant'];
  }
  const context = doc['context'] as Table | undefined;
  if (context !== undefined) {
    const c = config.context;
    if (context['window_tokens'] !== undefined) {
      c.windowTokens = int('context.window_tokens', context['window_tokens'], 1, MAX_WINDOW_TOKENS);
      c.windowSet = true;
    }
    if (context['trigger_ratio'] !== undefined)
      c.triggerRatio = ratio('context.trigger_ratio', context['trigger_ratio'], 0.5, 0.9);
    if (context['summarizer_route'] !== undefined) {
      const r = str('context.summarizer_route', context['summarizer_route']);
      // "" is the conversation's own route; anything else is a name the relay is asked for, as `route` is
      if (r !== '' && !/^[\x21-\x7e]{1,100}$/.test(r))
        throw new ConfigError('wrong_type', { key: 'context.summarizer_route' });
      if (redact(r) !== r)
        throw new ConfigError('secret_value', { key: 'context.summarizer_route' });
      c.summarizerRoute = r === '' ? undefined : r;
    }
    if (context['summary_max_tokens'] !== undefined)
      c.summaryMaxTokens = int(
        'context.summary_max_tokens',
        context['summary_max_tokens'],
        200,
        8000,
      );
    if (context['keep_recent_tokens'] !== undefined)
      c.keepRecentTokens = int(
        'context.keep_recent_tokens',
        context['keep_recent_tokens'],
        0,
        MAX_WINDOW_TOKENS,
      );
    if (context['auto_compact'] !== undefined) {
      if (typeof context['auto_compact'] !== 'boolean')
        throw new ConfigError('wrong_type', { key: 'context.auto_compact' });
      c.autoCompact = context['auto_compact'];
    }
    // The numbers have to work together (a window too small for the summary and the part that is kept would spend a
    // summariser call on every attempt and then refuse its result). agent-core's check is the one that knows; its
    // message names a key, so it is turned into one fixed sentence here.
    try {
      contextSettings(c);
    } catch {
      throw new ConfigError('context_combination');
    }
  }
  return { config, warnings };
}

/** The settings of the loop's compaction for a `[context]` table (throws a RangeError for a combination that cannot work). */
export function contextSettings(c: ContextConfig): ContextSettings {
  return defaultContextSettings({
    windowTokens: c.windowTokens,
    triggerRatio: c.triggerRatio,
    summaryMaxTokens: c.summaryMaxTokens,
    keepRecentTokens: c.keepRecentTokens,
    ...(c.summarizerRoute !== undefined ? { summarizerRoute: c.summarizerRoute } : {}),
    autoCompact: c.autoCompact,
  });
}

function unknown(path: string, redact: (s: string) => string): ConfigError {
  const key = shownKey(path, redact);
  return new ConfigError('unknown_key', key === undefined ? {} : { key });
}
