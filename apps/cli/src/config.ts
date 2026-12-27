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
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, normalize, sep } from 'node:path';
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

/** One `[mcp.servers.<name>]` table (the person's own file only: a project has no way to add one). */
export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  /** Literal values the person wrote. Never a secret (those are passed by NAME, in `envPassthrough`). Print as [redacted]. */
  env: Record<string, string>;
  envPassthrough: string[];
  cwd: 'private' | 'project';
  enabled: boolean;
  timeoutMs: number;
  startupTimeoutMs: number;
  maxResultBytes: number;
  toolsAllow?: string[];
  sandbox: 'inherit' | 'off';
  network: boolean;
  writable: string[];
}

export interface McpConfig {
  /** True: no sandbox in effect, no server is started. */
  requireSandbox: boolean;
  servers: McpServerConfig[];
}

export interface SandboxConfig {
  mode: 'off' | 'auto' | 'required';
  network: boolean;
  hide: string[];
  writable: string[];
}

export interface MediaConfig {
  enabled: boolean;
  outputDir: string;
  imageModel: string;
  videoRoute: string;
  sessionMaxCostUsd: number;
  imageMaxCostUsd: number;
  videoMaxCostUsd: number;
  videoMaxWaitMs: number;
}

export const MAX_MCP_SERVERS = 8;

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
  /** `[mcp]`, `[sandbox]`, `[media]`: from the person's own file only (see loadCliConfig). */
  mcp: McpConfig;
  sandbox: SandboxConfig;
  media: MediaConfig;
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
  | 'context_combination'
  | 'sandbox_combination'
  | 'in_workspace'
  | 'hard_linked';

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
  if (code === 'secret_key' && params['key'] !== undefined) return 'config.secret_key_named';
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
    mcp: { requireSandbox: false, servers: [] },
    sandbox: { mode: 'off', network: false, hide: [], writable: [] },
    media: {
      enabled: false,
      outputDir: 'generated',
      imageModel: 'image',
      videoRoute: 'video',
      sessionMaxCostUsd: 10,
      imageMaxCostUsd: 1,
      videoMaxCostUsd: 5,
      videoMaxWaitMs: 600_000,
    },
  };
}

export const configPath = (dirs: Dirs): string =>
  dirFile(dirs.config, 'cli.toml', process.platform);

// ------------------------------------------------------------------------------------------------ the file

const POSIX = process.platform !== 'win32';

const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

async function readConfigFile(
  path: string,
  projectRoot: string | null,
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
    // A link is followed (dotfile managers use them), but not into the project: whoever can write the project could
    // otherwise write the person's settings (an MCP server to start, media on, the sandbox off).
    if (projectRoot !== null) {
      let real: string;
      try {
        real = await realpath(path);
      } catch {
        throw new ConfigError('io');
      }
      if (isInside(real, projectRoot)) throw new ConfigError('in_workspace');
    }
    const st = await fh.stat();
    if (projectRoot !== null) {
      // the path may have been re-pointed between the open and the realpath above: what was opened must be what the
      // path resolves to now (device and inode)
      const now = await stat(path).catch(() => undefined);
      if (now === undefined || now.dev !== st.dev || now.ino !== st.ino)
        throw new ConfigError('io');
    }
    if (!st.isFile()) throw new ConfigError('not_regular');
    if (st.size > MAX_CONFIG_BYTES)
      throw new ConfigError('too_large', { limit: MAX_CONFIG_BYTES / 1024 });
    let groupWritable = false;
    // A second name for the file (a hard link, possibly from the project) is a second way to change it.
    if (POSIX && st.nlink > 1) throw new ConfigError('hard_linked');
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
  /(token(?!s)|secret|passw|(^|[-_])pass($|[-_])|credential|bearer|api[-_]?key|(^|[-_])key($|[-_])|(^|[-_])auth($|[-_]))/i;

const KNOWN_TOP = new Set([
  'route',
  'approval',
  'language',
  'limits',
  'shell',
  'paths',
  'context',
  'app_server',
  'mcp',
  'sandbox',
  'media',
]);
const KNOWN_NESTED: Record<string, Set<string>> = {
  limits: new Set(['max_tool_calls_per_turn', 'max_total_tokens', 'tool_result_max_chars']),
  shell: new Set(['timeout_ms', 'env_passthrough']),
  paths: new Set(['protected']),
  app_server: new Set(['allow_trust_grant']),
  mcp: new Set(['servers', 'require_sandbox']),
  sandbox: new Set(['mode', 'network', 'hide', 'writable']),
  media: new Set([
    'enabled',
    'output_dir',
    'image_model',
    'video_route',
    'session_max_cost_usd',
    'image_max_cost_usd',
    'video_max_cost_usd',
    'video_max_wait_ms',
  ]),
  context: new Set([
    'window_tokens',
    'trigger_ratio',
    'summarizer_route',
    'summary_max_tokens',
    'keep_recent_tokens',
    'auto_compact',
  ]),
};
/** Every key path `cli.toml` accepts (exported for the docs test). */
export const KNOWN_PATHS = new Set([
  ...KNOWN_TOP,
  ...Object.entries(KNOWN_NESTED).flatMap(([t, ks]) => [...ks].map((k) => `${t}.${k}`)),
]);

/** Pass 1: any key of any depth (arrays of tables included) that looks like a secret and is not a documented key. */
/** The path of the first key that looks like a secret's name, or undefined. */
function findSecretKey(v: unknown, prefix: string, depth: number): string | undefined {
  if (depth > 16) throw new ConfigError('too_deep'); // absurdly deep: refuse rather than recurse
  if (Array.isArray(v)) {
    for (const x of v) {
      const f = findSecretKey(x, prefix, depth + 1);
      if (f !== undefined) return f;
    }
    return undefined;
  }
  if (!isTable(v)) return undefined;
  for (const k of Object.keys(v)) {
    const path = prefix === '' ? k : `${prefix}.${k}`;
    if (!KNOWN_PATHS.has(path) && SECRET_KEY.test(k)) return path;
    const f = findSecretKey(v[k], path, depth + 1);
    if (f !== undefined) return f;
  }
  return undefined;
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

/**
 * `projectRoot`: the real path of the project. A cli.toml that is (or links to) a file inside it is refused.
 * The path itself comes from the user's own environment (see compose's resolveLocations); no file of the project
 * is ever consulted for settings.
 */
export async function loadCliConfig(
  path: string,
  t: Translator = createTranslator('en'),
  projectRoot: string | null,
): Promise<{ config: CliConfig; warnings: string[] }> {
  // `null` means "no project" (config.get without a cwd). Leaving the root out silently dropped the link protection,
  // so it is a required argument, and a relative one is a mistake of the caller, not something to pass quietly.
  if (projectRoot !== null && (projectRoot === '' || !isAbsolute(projectRoot)))
    throw new Error('loadCliConfig: projectRoot must be an absolute path or null');
  const redact = createRedactor([]);
  const config = defaultConfig();
  const warnings: string[] = [];
  const file = await readConfigFile(path, projectRoot);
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
  const secretAt = findSecretKey(doc, '', 0);
  if (secretAt !== undefined) {
    const shown = shownKey(secretAt, redact);
    throw new ConfigError('secret_key', shown === undefined ? {} : { key: shown });
  }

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
  readMcpSandboxMedia(doc, config, { redact, str, int, list });
  return { config, warnings };
}

type Guards = {
  redact: (s: string) => string;
  str: (key: string, v: unknown) => string;
  int: (key: string, v: unknown, min: number, max: number) => number;
  list: (key: string, v: unknown, ok: (s: string) => boolean) => string[];
};

const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
/** The keys of one `[mcp.servers.<name>]` table (exported for the docs test). */
export const SERVER_KEYS = new Set([
  'command',
  'args',
  'env',
  'env_passthrough',
  'cwd',
  'enabled',
  'timeout_ms',
  'startup_timeout_ms',
  'max_result_bytes',
  'tools_allow',
  'sandbox',
  'network',
  'writable',
]);
const SECRET_ENV_NAME = /TOKEN(?!S)|SECRET|PASS(WORD|WD)?(_|$)|(^|_)PASS|API_KEY|CREDENTIAL/i;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const MEDIA_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/;

/** An absolute path that is already in its normal form (no "..", no "." parts, no NUL), at most 4096 bytes. */
const absPath = (s: string): boolean =>
  s.length > 0 &&
  Buffer.byteLength(s) <= 4096 &&
  !s.includes('\0') &&
  isAbsolute(s) &&
  normalize(s) === s;

/** A relative path inside the project: plain segments only. */
const relDir = (s: string): boolean =>
  s.length > 0 &&
  s.length <= 200 &&
  !/[\\:\u0000-\u001f\u007f]/.test(s) &&
  !s.startsWith('~') &&
  s.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');

function readMcpSandboxMedia(doc: Table, config: CliConfig, g: Guards): void {
  const { redact, str, int } = g;
  const bool = (key: string, v: unknown): boolean => {
    if (typeof v !== 'boolean') throw new ConfigError('wrong_type', { key });
    return v;
  };
  const plain = (key: string, v: unknown, ok: (s: string) => boolean): string => {
    const s = str(key, v);
    if (!ok(s)) throw new ConfigError('wrong_type', { key });
    if (redact(s) !== s) throw new ConfigError('secret_value', { key });
    return s;
  };
  const strings = (
    key: string,
    v: unknown,
    max: number,
    ok: (s: string) => boolean,
    secretCheck = true,
  ): string[] => {
    if (!Array.isArray(v) || v.length > max) throw new ConfigError('wrong_type', { key });
    const out: string[] = [];
    for (const x of v) {
      if (typeof x !== 'string' || !ok(x)) throw new ConfigError('wrong_type', { key });
      if (secretCheck && redact(x) !== x) throw new ConfigError('secret_value', { key });
      out.push(x);
    }
    return out;
  };
  const paths = (key: string, v: unknown, max: number): string[] =>
    strings(key, v, max, (s) => absPath(s) && s !== '/', false);

  const sb = doc['sandbox'] as Table | undefined;
  if (sb !== undefined) {
    const c = config.sandbox;
    if (sb['mode'] !== undefined) {
      const m = str('sandbox.mode', sb['mode']);
      if (m !== 'off' && m !== 'auto' && m !== 'required')
        throw new ConfigError('wrong_type', { key: 'sandbox.mode' });
      c.mode = m;
    }
    if (sb['network'] !== undefined) c.network = bool('sandbox.network', sb['network']);
    if (sb['hide'] !== undefined) c.hide = paths('sandbox.hide', sb['hide'], 16);
    if (sb['writable'] !== undefined) c.writable = paths('sandbox.writable', sb['writable'], 8);
  }

  const md = doc['media'] as Table | undefined;
  if (md !== undefined) {
    const c = config.media;
    const cost = (key: string, v: unknown, max: number): number => {
      if (typeof v !== 'number' || !Number.isFinite(v))
        throw new ConfigError('wrong_type', { key });
      if (!(v > 0) || v > max) throw new ConfigError('out_of_range', { key, min: '>0', max });
      return v;
    };
    if (md['enabled'] !== undefined) c.enabled = bool('media.enabled', md['enabled']);
    if (md['output_dir'] !== undefined)
      c.outputDir = plain('media.output_dir', md['output_dir'], relDir);
    if (md['image_model'] !== undefined)
      c.imageModel = plain('media.image_model', md['image_model'], (s) => MEDIA_NAME.test(s));
    if (md['video_route'] !== undefined)
      c.videoRoute = plain('media.video_route', md['video_route'], (s) => MEDIA_NAME.test(s));
    if (md['session_max_cost_usd'] !== undefined)
      c.sessionMaxCostUsd = cost('media.session_max_cost_usd', md['session_max_cost_usd'], 10_000);
    if (md['image_max_cost_usd'] !== undefined)
      c.imageMaxCostUsd = cost('media.image_max_cost_usd', md['image_max_cost_usd'], 1000);
    if (md['video_max_cost_usd'] !== undefined)
      c.videoMaxCostUsd = cost('media.video_max_cost_usd', md['video_max_cost_usd'], 1000);
    if (md['video_max_wait_ms'] !== undefined)
      c.videoMaxWaitMs = int('media.video_max_wait_ms', md['video_max_wait_ms'], 1000, 1_800_000);
  }

  const mcp = doc['mcp'] as Table | undefined;
  if (mcp !== undefined) {
    if (mcp['require_sandbox'] !== undefined)
      config.mcp.requireSandbox = bool('mcp.require_sandbox', mcp['require_sandbox']);
    const servers = mcp['servers'];
    if (servers !== undefined) {
      if (!isTable(servers)) throw new ConfigError('wrong_type', { key: 'mcp.servers' });
      const names = Object.keys(servers);
      if (names.length > MAX_MCP_SERVERS)
        throw new ConfigError('out_of_range', { key: 'mcp.servers', min: 0, max: MAX_MCP_SERVERS });
      for (const name of names) {
        const tbl = servers[name];
        // the name is shown in later messages, so it is checked before anything else is said about the table
        if (!SERVER_NAME.test(name) || !isTable(tbl))
          throw new ConfigError('wrong_type', { key: 'mcp.servers' });
        config.mcp.servers.push(readServer(name, tbl, g, { bool, strings, paths }));
      }
    }
  }
  const required = config.sandbox.mode === 'required' || config.mcp.requireSandbox;
  if (required && config.mcp.servers.some((s) => s.sandbox === 'off'))
    throw new ConfigError('sandbox_combination');
}

function readServer(
  name: string,
  tbl: Table,
  g: Guards,
  h: {
    bool: (key: string, v: unknown) => boolean;
    strings: (
      key: string,
      v: unknown,
      max: number,
      ok: (s: string) => boolean,
      secret?: boolean,
    ) => string[];
    paths: (key: string, v: unknown, max: number) => string[];
  },
): McpServerConfig {
  const { redact, str, int } = g;
  const at = (k: string): string => `mcp.servers.${name}.${k}`;
  for (const k of Object.keys(tbl)) {
    if (!SERVER_KEYS.has(k)) throw unknown(at(k), redact);
  }
  const cmd = tbl['command'];
  if (
    typeof cmd !== 'string' ||
    cmd.length === 0 ||
    Buffer.byteLength(cmd) > 1024 ||
    /[\0\r\n]/.test(cmd)
  )
    throw new ConfigError('wrong_type', { key: at('command') });
  if (redact(cmd) !== cmd) throw new ConfigError('secret_value', { key: at('command') });
  const s: McpServerConfig = {
    name,
    command: cmd,
    args: [],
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
  };
  if (tbl['args'] !== undefined)
    s.args = h.strings(
      at('args'),
      tbl['args'],
      64,
      (x) => Buffer.byteLength(x) <= 4096 && !x.includes('\0'),
    );
  const env = tbl['env'];
  if (env !== undefined) {
    if (!isTable(env)) throw new ConfigError('wrong_type', { key: at('env') });
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k) || typeof v !== 'string' || v.length > 4096)
        throw new ConfigError('wrong_type', { key: at('env') });
      // a literal under a secret-looking NAME is refused whatever it is (the generic pass 1 has usually said so
      // already); a secret-looking VALUE under any name too. The relay-style secret is passed by name instead.
      if (SECRET_ENV_NAME.test(k)) {
        const shown = shownKey(`${at('env')}.${k}`, redact);
        throw new ConfigError('secret_key', shown === undefined ? {} : { key: shown });
      }
      if (redact(v) !== v) throw new ConfigError('secret_value', { key: at('env') });
      s.env[k] = v;
    }
  }
  if (tbl['env_passthrough'] !== undefined) {
    s.envPassthrough = [
      ...new Set(
        h.strings(
          at('env_passthrough'),
          tbl['env_passthrough'],
          100,
          (x) => ENV_NAME.test(x) && !x.toUpperCase().startsWith('FRAPTO_'),
        ),
      ),
    ];
  }
  if (tbl['cwd'] !== undefined) {
    const c = str(at('cwd'), tbl['cwd']);
    if (c !== 'private' && c !== 'project') throw new ConfigError('wrong_type', { key: at('cwd') });
    s.cwd = c;
  }
  if (tbl['enabled'] !== undefined) s.enabled = h.bool(at('enabled'), tbl['enabled']);
  if (tbl['timeout_ms'] !== undefined)
    s.timeoutMs = int(at('timeout_ms'), tbl['timeout_ms'], 1, 600_000);
  if (tbl['startup_timeout_ms'] !== undefined)
    s.startupTimeoutMs = int(at('startup_timeout_ms'), tbl['startup_timeout_ms'], 1, 120_000);
  if (tbl['max_result_bytes'] !== undefined)
    s.maxResultBytes = int(at('max_result_bytes'), tbl['max_result_bytes'], 1, 1_048_576);
  if (tbl['tools_allow'] !== undefined)
    s.toolsAllow = h.strings(at('tools_allow'), tbl['tools_allow'], 100, (x) => TOOL_NAME.test(x));
  if (tbl['sandbox'] !== undefined) {
    const v = str(at('sandbox'), tbl['sandbox']);
    if (v !== 'inherit' && v !== 'off') throw new ConfigError('wrong_type', { key: at('sandbox') });
    s.sandbox = v;
  }
  if (tbl['network'] !== undefined) s.network = h.bool(at('network'), tbl['network']);
  if (tbl['writable'] !== undefined) s.writable = h.paths(at('writable'), tbl['writable'], 8);
  return s;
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
