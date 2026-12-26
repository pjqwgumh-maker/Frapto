// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { MAX_PROMPT_BYTES, UsageError, parseArgs, type CliArgs } from './args.ts';

const TTY = { stdinIsTTY: true };
const PIPE = { stdinIsTTY: false };

function parse(argv: string[], io = TTY): CliArgs {
  return parseArgs(argv, io);
}
function usageCode(argv: string[], io = TTY): string {
  try {
    parseArgs(argv, io);
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as UsageError).code;
  }
  throw new Error('expected a UsageError');
}

describe('parseArgs: accepted forms', () => {
  const table: [string, string[], Partial<CliArgs>, { stdinIsTTY: boolean }?][] = [
    ['bare frapto is the TUI', [], { mode: 'tui', outputFormat: 'text', noSession: false }],
    ['-p with a prompt', ['-p', 'fix it'], { mode: 'print', prompt: 'fix it' }],
    ['--print with a prompt', ['--print', 'fix it'], { mode: 'print', prompt: 'fix it' }],
    ['prompt before -p', ['fix it', '-p'], { mode: 'print', prompt: 'fix it' }],
    ['exec is an alias of -p', ['exec', 'fix it'], { mode: 'print', prompt: 'fix it' }],
    ['unquoted words are joined', ['-p', 'fix', 'the', 'bug'], { prompt: 'fix the bug' }],
    ['-- ends the options', ['-p', '--', '--weird', 'prompt'], { prompt: '--weird prompt' }],
    ['a prompt that is a lone dash is read from stdin', ['-p', '-'], { mode: 'print' }, PIPE],
    ['-p reads stdin when it is a pipe', ['-p'], { mode: 'print' }, PIPE],
    ['exec reads stdin when it is a pipe', ['exec'], { mode: 'print' }, PIPE],
    ['--version', ['--version'], { mode: 'version' }],
    ['-v', ['-v'], { mode: 'version' }],
    ['--help', ['--help'], { mode: 'help' }],
    ['-h', ['-h'], { mode: 'help' }],
    ['--output-format json', ['-p', 'x', '--output-format', 'json'], { outputFormat: 'json' }],
    ['--output-format=json', ['-p', 'x', '--output-format=json'], { outputFormat: 'json' }],
    ['--approval value', ['--approval', 'auto-edit'], { approval: 'auto-edit' }],
    ['--approval=full-auto', ['--approval=full-auto'], { approval: 'full-auto' }],
    ['--route', ['--route', 'frapto/auto'], { route: 'frapto/auto' }],
    ['--route=main', ['--route=main'], { route: 'main' }],
    ['--cwd', ['--cwd', '/tmp/x'], { cwd: '/tmp/x' }],
    ['--cwd=dir', ['--cwd=rel/dir'], { cwd: 'rel/dir' }],
    ['--max-tool-calls', ['-p', 'x', '--max-tool-calls', '7'], { maxToolCalls: 7 }],
    ['--max-tool-calls=50', ['--max-tool-calls=50'], { maxToolCalls: 50 }],
    ['--no-session', ['-p', 'x', '--no-session'], { noSession: true }],
    ['--verbose', ['-p', 'x', '--verbose'], { verbose: true }],
    ['--debug', ['--debug'], { debug: true }],
    ['--continue is resume latest', ['--continue'], { mode: 'tui', resume: 'latest' }],
    ['--resume alone is latest', ['--resume'], { resume: 'latest' }],
    ['--resume=latest', ['--resume=latest'], { resume: 'latest' }],
    ['--resume with an id', ['--resume', 's_abcdefghijklmnop'], { resume: 's_abcdefghijklmnop' }],
    ['--resume=id', ['--resume=s_abcdefghijklmnop'], { resume: 's_abcdefghijklmnop' }],
    ['resume subcommand', ['resume'], { mode: 'tui', resume: 'latest' }],
    ['resume <id>', ['resume', 's_abcdefghijklmnop'], { resume: 's_abcdefghijklmnop' }],
    [
      '--resume after the prompt means latest',
      ['-p', 'continue the work', '--resume'],
      { mode: 'print', resume: 'latest', prompt: 'continue the work' },
    ],
    [
      '--resume before another option means latest',
      ['--resume', '-p', 'continue the work'],
      { mode: 'print', resume: 'latest', prompt: 'continue the work' },
    ],
    [
      'exec with flags on both sides',
      ['--approval', 'full-auto', 'exec', 'do it', '--verbose'],
      { mode: 'print', prompt: 'do it', approval: 'full-auto', verbose: true },
    ],
    [
      'exec and -p together mean the same thing',
      ['exec', '-p', 'x'],
      { mode: 'print', prompt: 'x' },
    ],
    ['a prompt containing an equals sign', ['-p', 'a=b'], { prompt: 'a=b' }],
    ['-p makes exec and resume plain words', ['-p', 'exec', 'resume'], { prompt: 'exec resume' }],
  ];
  it.each(table)('%s', (_name, argv, expected, io) => {
    expect(parse(argv, io ?? TTY)).toMatchObject(expected);
  });

  it('defaults: text output, no session flags, nothing optional set', () => {
    const a = parse([]);
    expect(a).toEqual({
      mode: 'tui',
      outputFormat: 'text',
      noSession: false,
      verbose: false,
      debug: false,
    });
  });

  it('print mode without a prompt leaves the prompt undefined (the caller reads stdin)', () => {
    expect(parse(['-p'], PIPE).prompt).toBeUndefined();
    expect(parse(['-p', '-'], PIPE).prompt).toBeUndefined();
  });

  it('does not read argv from anywhere else and does not mutate its input', () => {
    const argv = ['-p', 'x', '--verbose'];
    const copy = [...argv];
    parse(argv);
    expect(argv).toEqual(copy);
  });
});

describe('parseArgs: every UsageError', () => {
  const table: [string, string[], string, { stdinIsTTY: boolean }?][] = [
    ['unknown long flag', ['--nope'], 'unknown_option'],
    ['unknown short flag', ['-z'], 'unknown_option'],
    ['bundled short flags', ['-pv'], 'unknown_option'],
    ['unknown flag with a value', ['--nope=1'], 'unknown_option'],
    ['a token-like flag', ['--token=abc'], 'unknown_option_secret'],
    ['an api-key-like flag', ['--api-key', 'abc'], 'unknown_option_secret'],
    ['a password-like flag', ['--password=abc'], 'unknown_option_secret'],
    ['a secret-like flag', ['--client-secret=abc'], 'unknown_option_secret'],
    ['a value flag with no value', ['--approval'], 'missing_value'],
    ['a value flag followed by a flag', ['--route', '--verbose'], 'missing_value'],
    ['an empty value after =', ['--approval='], 'missing_value'],
    ['an empty route', ['--route='], 'missing_value'],
    ['a boolean flag with a value', ['--verbose=yes'], 'unexpected_value'],
    ['--no-session with a value', ['--no-session=1'], 'unexpected_value'],
    ['-p given twice', ['-p', 'x', '-p'], 'duplicate'],
    ['--approval given twice', ['--approval', 'suggest', '--approval', 'full-auto'], 'duplicate'],
    ['--approval= given twice', ['--approval=suggest', '--approval=suggest'], 'duplicate'],
    ['--verbose given twice', ['--verbose', '--verbose'], 'duplicate'],
    ['--route given twice', ['--route=a', '--route=b'], 'duplicate'],
    ['--print and -p together are the same flag twice', ['--print', '-p', 'x'], 'duplicate'],
    ['a bad approval mode', ['--approval', 'yolo'], 'bad_approval'],
    ['an approval in the wrong case', ['--approval=FULL-AUTO'], 'bad_approval'],
    ['a bad output format', ['-p', 'x', '--output-format', 'xml'], 'bad_output_format'],
    ['--output-format without -p', ['--output-format', 'json'], 'output_format_needs_print'],
    ['max-tool-calls zero', ['--max-tool-calls', '0'], 'bad_max_tool_calls'],
    ['max-tool-calls above the ceiling', ['--max-tool-calls', '51'], 'bad_max_tool_calls'],
    ['max-tool-calls not a number', ['--max-tool-calls', 'many'], 'bad_max_tool_calls'],
    ['max-tool-calls with a sign', ['--max-tool-calls', '+5'], 'bad_max_tool_calls'],
    ['max-tool-calls exponent', ['--max-tool-calls', '1e1'], 'bad_max_tool_calls'],
    ['max-tool-calls decimal', ['--max-tool-calls=2.5'], 'bad_max_tool_calls'],
    ['a route with a space', ['--route', 'a b'], 'bad_route'],
    ['a route with a control character', ['--route=a\u001bb'], 'bad_route'],
    ['a very long route', [`--route=${'a'.repeat(101)}`], 'bad_route'],
    ['a cwd with a NUL', ['--cwd=a\u0000b'], 'bad_cwd'],
    ['--resume with a bad id', ['--resume=../../etc/passwd'], 'bad_resume'],
    // a word after --resume is its value in both spellings: a typo is an error, never a prompt word and never "latest"
    ['--resume <typo>', ['-p', 'fix it', '--resume', 's_abc'], 'bad_resume'],
    ['--resume=<typo> (same)', ['-p', 'fix it', '--resume=s_abc'], 'bad_resume'],
    ['--resume followed by a prompt', ['-p', '--resume', 'continue the work'], 'bad_resume'],
    ['--resume with an id of the wrong length', ['--resume', 's_abcdefghijklmno'], 'bad_resume'],
    ['resume with a bad id', ['resume', 'nonsense'], 'bad_resume'],
    ['--resume and --continue', ['--resume', '--continue'], 'resume_conflict'],
    ['--resume and the resume command', ['resume', '--resume'], 'resume_conflict'],
    ['--continue and the resume command', ['resume', '--continue'], 'resume_conflict'],
    ['--resume with --no-session', ['--resume', '--no-session'], 'resume_with_no_session'],
    [
      'an extra word after resume <id>',
      ['resume', 's_abcdefghijklmnop', 'more'],
      'unexpected_argument',
    ],
    ['words without -p', ['fix', 'the', 'bug'], 'unexpected_argument'],
    ['--version with a stray word', ['--version', 'extra'], 'unexpected_argument'],
    ['an empty prompt', ['-p', ''], 'empty_prompt'],
    ['a whitespace prompt', ['-p', '  \n\t '], 'empty_prompt'],
    ['an empty prompt for exec', ['exec', ''], 'empty_prompt'],
    ['-p with no prompt on a terminal', ['-p'], 'prompt_needs_input'],
    ['exec with no prompt on a terminal', ['exec'], 'prompt_needs_input'],
    ['a lone dash on a terminal', ['-p', '-'], 'prompt_needs_input'],
    ['a prompt over the size cap', ['-p', 'x'.repeat(MAX_PROMPT_BYTES + 1)], 'prompt_too_large'],
  ];
  it.each(table)('%s', (_name, argv, code, io) => {
    expect(usageCode(argv, io ?? TTY)).toBe(code);
  });

  it('a prompt exactly at the cap is accepted', () => {
    expect(parse(['-p', 'x'.repeat(MAX_PROMPT_BYTES)]).prompt?.length).toBe(MAX_PROMPT_BYTES);
  });

  it('the cap counts bytes, not characters', () => {
    expect(usageCode(['-p', 'あ'.repeat(Math.ceil(MAX_PROMPT_BYTES / 3) + 1)])).toBe(
      'prompt_too_large',
    );
  });

  it('a value flag may not take the next flag as its value, but = accepts a dash value', () => {
    expect(parse(['--cwd=-odd']).cwd).toBe('-odd');
  });

  it('after -- a flag-looking word is prompt text, even a secret-looking one', () => {
    expect(parse(['-p', '--', '--token=abc']).prompt).toBe('--token=abc');
  });
});

describe('parseArgs: secrets never appear in errors', () => {
  it('does not echo values or the text of an unknown option', () => {
    for (const argv of [
      ['--token=hunter2-not-a-real-secret'],
      ['--api-key', 'hunter2-not-a-real-secret'],
      ['-x', 'hunter2'],
      ['--approval', 'hunter2-not-a-real-secret'],
      ['--route=hunter2 not a route'],
      ['--output-format=hunter2', '-p', 'x'],
      ['--max-tool-calls=hunter2'],
      ['--resume=hunter2'],
      ['hunter2', 'frl_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
    ]) {
      try {
        parseArgs(argv, TTY);
        throw new Error('expected a UsageError');
      } catch (e) {
        expect(e).toBeInstanceOf(UsageError);
        const text = `${(e as UsageError).message} ${JSON.stringify((e as UsageError).params)}`;
        expect(text).not.toContain('hunter2');
        expect(text).not.toContain('frl_');
      }
    }
  });

  it('names an unknown option only when its name is plain', () => {
    const plain = (() => {
      try {
        parseArgs(['--frobnicate'], TTY);
      } catch (e) {
        return e as UsageError;
      }
      throw new Error('no error');
    })();
    expect(plain.params['name']).toBe('--frobnicate');
    const odd = (() => {
      try {
        parseArgs(['--frl_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=1'], TTY);
      } catch (e) {
        return e as UsageError;
      }
      throw new Error('no error');
    })();
    expect(JSON.stringify(odd.params)).not.toContain('frl_');
  });

  it('there is no option that takes a secret', () => {
    for (const name of [
      'token',
      'relay-token',
      'key',
      'api-key',
      'password',
      'secret',
      'relay-url',
    ]) {
      expect(() => parseArgs([`--${name}`, 'x'], TTY)).toThrow(UsageError);
    }
  });
});

describe('parseArgs: the app-server command', () => {
  it('app-server parses with its flags', () => {
    expect(parse(['app-server'], PIPE)).toMatchObject({
      mode: 'app-server',
      appServer: { maxSessions: 8, approvalTimeoutSec: 600 },
    });
    const a = parse(
      ['app-server', '--max-sessions', '3', '--approval-timeout=45', '--parent-pid', '4242'],
      PIPE,
    );
    expect(a.appServer).toEqual({ maxSessions: 3, approvalTimeoutSec: 45, parentPid: 4242 });
    // options may come before the word, and --debug is the one general option that is allowed
    expect(parse(['--max-sessions=2', 'app-server', '--debug'], PIPE)).toMatchObject({
      mode: 'app-server',
      debug: true,
      appServer: { maxSessions: 2 },
    });
    // only the first word is the command: after -p it is part of the prompt
    expect(parse(['-p', 'app-server'], PIPE)).toMatchObject({
      mode: 'print',
      prompt: 'app-server',
    });
    expect(parse(['exec', 'app-server'], PIPE)).toMatchObject({ mode: 'print' });
  });

  it('app-server with -p, --resume, --cwd or a prompt is a usage error', () => {
    for (const extra of [
      ['-p'],
      ['--print'],
      ['--resume'],
      ['--resume', 'latest'],
      ['--continue'],
      ['--cwd', '/tmp'],
      ['--route', 'frapto/auto'],
      ['--approval', 'suggest'],
      ['--output-format', 'json'],
      ['--max-tool-calls', '3'],
      ['--no-session'],
      ['--verbose'],
    ]) {
      expect(usageCode(['app-server', ...extra], PIPE), extra.join(' ')).toBe(
        'app_server_conflict',
      );
    }
    expect(usageCode(['app-server', 'fix', 'it'], PIPE)).toBe('unexpected_argument');
    expect(usageCode(['app-server', 'resume'], PIPE)).toBe('unexpected_argument');
    expect(usageCode(['app-server', '--', 'x'], PIPE)).toBe('unexpected_argument');
    expect(usageCode(['app-server', '--version'], PIPE)).toBe('unexpected_argument');
  });

  it('--max-sessions and --approval-timeout are range checked', () => {
    for (const v of ['0', '9', '-1', '1.5', '', 'abc', '08', '1e1', '99999999999999999999'])
      expect(usageCode(['app-server', `--max-sessions=${v}`], PIPE), v).toMatch(
        /^(bad_max_sessions|missing_value)$/,
      );
    for (const v of ['1', '8'])
      expect(parse(['app-server', '--max-sessions', v], PIPE).appServer?.maxSessions).toBe(
        Number(v),
      );
    for (const v of ['9', '3601', '0', '-5', 'x', '10.5', '007'])
      expect(usageCode(['app-server', '--approval-timeout', v], PIPE), v).toMatch(
        /^(bad_approval_timeout|missing_value)$/,
      );
    for (const v of ['10', '3600'])
      expect(
        parse(['app-server', '--approval-timeout', v], PIPE).appServer?.approvalTimeoutSec,
      ).toBe(Number(v));
    for (const v of ['0', '-1', 'abc', '1.5', '2147483648'])
      expect(usageCode(['app-server', '--parent-pid', v], PIPE), v).toMatch(
        /^(bad_parent_pid|missing_value)$/,
      );
    expect(usageCode(['app-server', '--max-sessions'], PIPE)).toBe('missing_value');
    expect(usageCode(['app-server', '--max-sessions', '1', '--max-sessions', '2'], PIPE)).toBe(
      'duplicate',
    );
  });

  it('the app-server flags mean nothing to the other modes', () => {
    for (const flag of [
      ['--max-sessions', '2'],
      ['--approval-timeout', '30'],
      ['--parent-pid', '5'],
    ]) {
      expect(usageCode(['-p', 'x', ...flag], PIPE)).toBe('app_server_only');
      expect(usageCode([...flag], TTY)).toBe('app_server_only');
    }
  });

  it('errors about the app-server flags never echo the value', () => {
    for (const flag of ['--max-sessions', '--approval-timeout', '--parent-pid']) {
      try {
        parseArgs(['app-server', `${flag}=frl_SECRETSECRETSECRETSECRET1234`], PIPE);
        throw new Error('no error');
      } catch (e) {
        expect(e).toBeInstanceOf(UsageError);
        expect(JSON.stringify((e as UsageError).params) + (e as Error).message).not.toContain(
          'SECRET',
        );
      }
    }
  });

  it('only a first word app-server is the command: "-p app-server" is a prompt', () => {
    const a = parse(['-p', 'app-server'], PIPE);
    expect(a.mode).toBe('print');
    expect(a.prompt).toBe('app-server');
  });
});
