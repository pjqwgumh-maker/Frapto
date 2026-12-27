// SPDX-License-Identifier: Apache-2.0
//
// The command line. Hand-written (not node:util parseArgs) because `--resume [id]` has an optional value and
// because every error must be one that never repeats the text it was given: a value may be (or contain) a secret
// that somebody typed by mistake. There is NO option that takes a secret, and none will be added: the relay token
// comes from relay.json or the environment, never from argv (`ps` shows argv to every user).
import {
  APPROVAL_MODES,
  MAX_TOOL_CALLS_PER_TURN,
  SESSION_ID_RE,
  isApprovalMode,
  type ApprovalMode,
} from '@frapto/agent-core';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@frapto/app-server-protocol';
import { en } from './messages/en.ts';
import { format, type Params } from './messages/index.ts';

/** The prompt (argument or standard input) may be this big, in bytes. */
export const MAX_PROMPT_BYTES = 1024 * 1024;

export type CliMode = 'tui' | 'print' | 'version' | 'help' | 'app-server';

/** What `frapto app-server` is started with (defaults filled in). */
export interface AppServerArgs {
  /** 1 to 8. */
  maxSessions: number;
  /** How long an approval question waits for an answer, in seconds (10 to 3600). */
  approvalTimeoutSec: number;
  /** When this process disappears the server stops (the client that started it). */
  parentPid?: number;
}

export const DEFAULT_MAX_SESSIONS = 8;
export const DEFAULT_APPROVAL_TIMEOUT_SEC = DEFAULT_APPROVAL_TIMEOUT_MS / 1000;

export interface CliArgs {
  mode: CliMode;
  /** The prompt of -p. Undefined: read it from standard input. */
  prompt?: string;
  outputFormat: 'text' | 'json';
  approval?: ApprovalMode;
  route?: string;
  cwd?: string;
  /** 'latest' or a session id. */
  resume?: string;
  noSession: boolean;
  maxToolCalls?: number;
  verbose: boolean;
  debug: boolean;
  /** Only in the app-server mode. */
  appServer?: AppServerArgs;
}

export type UsageCode =
  | 'unknown_option'
  | 'unknown_option_secret'
  | 'missing_value'
  | 'unexpected_value'
  | 'duplicate'
  | 'bad_approval'
  | 'bad_output_format'
  | 'output_format_needs_print'
  | 'bad_max_tool_calls'
  | 'bad_route'
  | 'bad_cwd'
  | 'bad_resume'
  | 'resume_conflict'
  | 'resume_with_no_session'
  | 'unexpected_argument'
  | 'empty_prompt'
  | 'prompt_needs_input'
  | 'prompt_too_large'
  | 'bad_stdin'
  | 'stdin_read'
  | 'app_server_conflict'
  | 'app_server_only'
  | 'bad_max_sessions'
  | 'bad_approval_timeout'
  | 'bad_parent_pid';

/**
 * The command line is not valid. `code` and `params` let main() say it in the user's language; `message` is the
 * English text. Params hold only fixed words, numbers and (when it is plainly an option name) the option's name.
 */
export class UsageError extends Error {
  readonly code: UsageCode;
  readonly params: Params;
  constructor(code: UsageCode, params: Params = {}) {
    super(format(en[usageKey(code, params)], params));
    this.name = 'UsageError';
    this.code = code;
    this.params = params;
  }
}

/** The catalogue key for an error (an unknown option whose name is not shown has its own sentence). */
export function usageKey(code: UsageCode, params: Params): keyof typeof en {
  if (code === 'unknown_option' && params['name'] === undefined)
    return 'usage.unknown_option_plain';
  return `usage.${code}`;
}

// Short, lower-case words only: the name of a mistyped option is shown, a long run of characters (which could be a
// pasted secret) never is.
const PLAIN_LONG = /^--[a-z][a-z0-9]{0,11}(?:-[a-z0-9]{1,12}){0,3}$/;
const PLAIN_SHORT = /^-[A-Za-z]$/;
const SECRET_LIKE = /(token|secret|passw|credential|bearer|api-?key|(^|-)key($|-)|(^|-)auth($|-))/i;
const ROUTE_RE = /^[\x21-\x7e]{1,100}$/;

type Canon =
  | 'print'
  | 'version'
  | 'help'
  | 'noSession'
  | 'verbose'
  | 'debug'
  | 'continue'
  | 'outputFormat'
  | 'approval'
  | 'route'
  | 'cwd'
  | 'maxToolCalls'
  | 'resume'
  | 'maxSessions'
  | 'approvalTimeout'
  | 'parentPid';

const BOOLEAN: Record<string, Canon> = {
  '--print': 'print',
  '-p': 'print',
  '--version': 'version',
  '-v': 'version',
  '--help': 'help',
  '-h': 'help',
  '--no-session': 'noSession',
  '--verbose': 'verbose',
  '--debug': 'debug',
  '--continue': 'continue',
};
const VALUE: Record<string, Canon> = {
  '--output-format': 'outputFormat',
  '--approval': 'approval',
  '--route': 'route',
  '--cwd': 'cwd',
  '--max-tool-calls': 'maxToolCalls',
  '--max-sessions': 'maxSessions',
  '--approval-timeout': 'approvalTimeout',
  '--parent-pid': 'parentPid',
};

const isResumeWord = (s: string): boolean => s === 'latest' || SESSION_ID_RE.test(s);

interface Word {
  value: string;
  /** -p / --print appeared earlier on the command line: `exec` and `resume` are then ordinary words. */
  printBefore: boolean;
  /** After `--`. */
  literal: boolean;
}

export function parseArgs(argv: readonly string[], io: { stdinIsTTY: boolean }): CliArgs {
  const seen = new Set<Canon>();
  const once = (c: Canon, name: string): void => {
    if (seen.has(c)) throw new UsageError('duplicate', { name });
    seen.add(c);
    names.set(c, name);
  };
  const words: Word[] = [];
  let outputFormat: 'text' | 'json' = 'text';
  let approval: ApprovalMode | undefined;
  let route: string | undefined;
  let cwd: string | undefined;
  let maxToolCalls: number | undefined;
  let resume: string | undefined;
  let maxSessions: number | undefined;
  let approvalTimeoutSec: number | undefined;
  let parentPid: number | undefined;
  const names = new Map<Canon, string>();
  let printSeen = false;
  let literal = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (literal) {
      words.push({ value: tok, printBefore: printSeen, literal: true });
      continue;
    }
    if (tok === '--') {
      literal = true;
      continue;
    }
    if (tok === '-' || !tok.startsWith('-')) {
      words.push({ value: tok, printBefore: printSeen, literal: false });
      continue;
    }
    // an option
    const eq = tok.startsWith('--') ? tok.indexOf('=') : -1;
    const name = eq >= 0 ? tok.slice(0, eq) : tok;
    const inline = eq >= 0 ? tok.slice(eq + 1) : undefined;
    const shown = PLAIN_LONG.test(name) || PLAIN_SHORT.test(name) ? name : undefined;

    const boolCanon = BOOLEAN[name];
    if (boolCanon !== undefined) {
      if (inline !== undefined) throw new UsageError('unexpected_value', { name });
      once(boolCanon, name);
      if (boolCanon === 'print') printSeen = true;
      continue;
    }
    const valueCanon = VALUE[name];
    if (valueCanon !== undefined || name === '--resume') {
      const canon: Canon = valueCanon ?? 'resume';
      once(canon, name);
      let value: string | undefined = inline;
      if (value === undefined) {
        const next = argv[i + 1];
        if (canon === 'resume') {
          // the value is optional, and the same in both spellings: a word that follows is the value (and is checked
          // below), so a typo is an error and never silently "latest"; no word (or an option) means "latest"
          if (next !== undefined && (next === '-' || !next.startsWith('-'))) {
            value = next;
            i++;
          } else {
            value = 'latest';
          }
        } else {
          if (next === undefined || next.startsWith('-'))
            throw new UsageError('missing_value', { name });
          value = next;
          i++;
        }
      } else if (value === '') {
        throw new UsageError(
          canon === 'resume' ? 'bad_resume' : 'missing_value',
          canon === 'resume' ? {} : { name },
        );
      }
      switch (canon) {
        case 'outputFormat':
          if (value !== 'text' && value !== 'json')
            throw new UsageError('bad_output_format', { name });
          outputFormat = value;
          break;
        case 'approval':
          if (!isApprovalMode(value))
            throw new UsageError('bad_approval', { name, allowed: APPROVAL_MODES.join(', ') });
          approval = value;
          break;
        case 'route':
          if (!ROUTE_RE.test(value)) throw new UsageError('bad_route', { name });
          route = value;
          break;
        case 'cwd':
          if (value.includes('\0') || value.length > 4096)
            throw new UsageError('bad_cwd', { name });
          cwd = value;
          break;
        case 'maxToolCalls': {
          const n = /^[1-9][0-9]{0,2}$/.test(value) ? Number(value) : NaN;
          if (!(n >= 1 && n <= MAX_TOOL_CALLS_PER_TURN)) {
            throw new UsageError('bad_max_tool_calls', { name, max: MAX_TOOL_CALLS_PER_TURN });
          }
          maxToolCalls = n;
          break;
        }
        case 'resume':
          if (!isResumeWord(value)) throw new UsageError('bad_resume');
          resume = value;
          break;
        case 'maxSessions': {
          const n = /^[1-9][0-9]{0,1}$/.test(value) ? Number(value) : NaN;
          if (!(n >= 1 && n <= 8)) throw new UsageError('bad_max_sessions', { name, max: 8 });
          maxSessions = n;
          break;
        }
        case 'approvalTimeout': {
          const n = /^[1-9][0-9]{1,3}$/.test(value) ? Number(value) : NaN;
          if (!(n >= 10 && n <= 3600))
            throw new UsageError('bad_approval_timeout', { name, min: 10, max: 3600 });
          approvalTimeoutSec = n;
          break;
        }
        case 'parentPid': {
          const n = /^[1-9][0-9]{0,9}$/.test(value) ? Number(value) : NaN;
          if (!(n >= 1 && n <= 2 ** 31 - 1)) throw new UsageError('bad_parent_pid', { name });
          parentPid = n;
          break;
        }
        default:
          break;
      }
      continue;
    }
    // unknown: name it only when it is plainly an option name; never its value
    if (shown !== undefined && SECRET_LIKE.test(shown))
      throw new UsageError('unknown_option_secret', { name: shown });
    throw new UsageError('unknown_option', shown !== undefined ? { name: shown } : {});
  }

  // ---- subcommands: the first word, when no -p came before it
  let resumeCommand = false;
  let execCommand = false;
  const rest = [...words];
  const first = rest[0];
  if (first !== undefined && !first.literal && !first.printBefore) {
    if (first.value === 'exec') {
      execCommand = true;
      rest.shift();
    } else if (first.value === 'resume') {
      resumeCommand = true;
      rest.shift();
    }
  }
  const print = printSeen || execCommand;

  // ---- app-server: the first word, when no -p came before it; it takes its own flags and almost nothing else
  const appServerOnly: Canon[] = ['maxSessions', 'approvalTimeout', 'parentPid'];
  if (first !== undefined && !first.literal && !first.printBefore && first.value === 'app-server') {
    rest.shift();
    if (seen.has('version') || seen.has('help') || rest.length > 0 || literal)
      throw new UsageError('unexpected_argument');
    for (const c of seen) {
      if (c === 'debug' || appServerOnly.includes(c)) continue;
      throw new UsageError('app_server_conflict', { name: names.get(c) ?? '' });
    }
    return finish('app-server');
  }
  for (const c of appServerOnly) {
    if (seen.has(c)) throw new UsageError('app_server_only', { name: names.get(c) ?? '' });
  }

  if (resumeCommand) {
    if (resume !== undefined || seen.has('continue')) throw new UsageError('resume_conflict');
    const idWord = rest[0];
    if (idWord !== undefined && !idWord.literal) {
      if (isResumeWord(idWord.value)) {
        resume = idWord.value;
        rest.shift();
      } else if (!print) {
        throw new UsageError('bad_resume');
      }
    }
    resume ??= 'latest';
  }
  if (seen.has('continue')) {
    if (resume !== undefined) throw new UsageError('resume_conflict');
    resume = 'latest';
  }
  if (resume !== undefined && seen.has('noSession')) throw new UsageError('resume_with_no_session');

  // ---- version / help stand alone
  if (seen.has('version') || seen.has('help')) {
    if (
      rest.length > 0 ||
      resumeCommand ||
      execCommand ||
      (seen.has('version') && seen.has('help'))
    ) {
      throw new UsageError('unexpected_argument');
    }
    return finish(seen.has('help') ? 'help' : 'version');
  }

  if (!print) {
    if (rest.length > 0) throw new UsageError('unexpected_argument');
    if (outputFormat !== 'text' || seen.has('outputFormat')) {
      throw new UsageError('output_format_needs_print', { name: '--output-format' });
    }
    return finish('tui');
  }

  // ---- print: the prompt
  let prompt: string | undefined;
  const onlyDash = rest.length === 1 && rest[0]!.value === '-' && !rest[0]!.literal;
  if (rest.length === 0 || onlyDash) {
    if (io.stdinIsTTY) throw new UsageError('prompt_needs_input');
  } else {
    prompt = rest.map((w) => w.value).join(' ');
    if (prompt.trim() === '') throw new UsageError('empty_prompt');
    if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
      throw new UsageError('prompt_too_large', { limit: MAX_PROMPT_BYTES });
    }
  }
  return finish('print', prompt);

  function finish(mode: CliMode, p?: string): CliArgs {
    const a: CliArgs = {
      mode,
      outputFormat,
      noSession: seen.has('noSession'),
      verbose: seen.has('verbose'),
      debug: seen.has('debug'),
    };
    if (p !== undefined) a.prompt = p;
    if (approval !== undefined) a.approval = approval;
    if (route !== undefined) a.route = route;
    if (cwd !== undefined) a.cwd = cwd;
    if (resume !== undefined) a.resume = resume;
    if (maxToolCalls !== undefined) a.maxToolCalls = maxToolCalls;
    if (mode === 'app-server') {
      a.appServer = {
        maxSessions: maxSessions ?? DEFAULT_MAX_SESSIONS,
        approvalTimeoutSec: approvalTimeoutSec ?? DEFAULT_APPROVAL_TIMEOUT_SEC,
        ...(parentPid !== undefined ? { parentPid } : {}),
      };
    }
    return a;
  }
}
