// SPDX-License-Identifier: Apache-2.0
//
// What the CLI says to a person, in English. ja.ts has the same keys and the same {placeholders}
// (messages.test.ts enforces it). A {placeholder} receives a value that is already safe to show: a fixed word, a
// number, or text that went through the redactor and the terminal sanitiser. Never put a secret in a param.
export const en = {
  // ---- command line
  'usage.hint': 'Run "frapto --help" for usage.',
  'usage.tui_unavailable':
    'The interactive mode is not available yet. Use "frapto -p <prompt>" for a single, non-interactive request.',
  'usage.unknown_option': 'unknown option {name}',
  'usage.unknown_option_plain': 'unknown option',
  'usage.unknown_option_secret':
    'unknown option {name}. No option takes a secret: the relay token comes from relay.json (written by the relay) or from FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN.',
  'usage.missing_value': 'option {name} needs a value',
  'usage.unexpected_value': 'option {name} does not take a value',
  'usage.duplicate': 'option {name} was given more than once',
  'usage.bad_approval': 'option {name} must be one of: {allowed}',
  'usage.bad_output_format': 'option {name} must be "text" or "json"',
  'usage.output_format_needs_print': 'option {name} can only be used with -p',
  'usage.bad_max_tool_calls': 'option {name} must be a whole number from 1 to {max}',
  'usage.bad_route':
    'option {name} must be a route name: printable characters, no spaces, at most 100',
  'usage.bad_cwd': 'option {name} is not a usable directory name',
  'usage.bad_resume':
    'the session to resume must be "latest" or a session id (s_ and 16 characters); a word after --resume is taken as the id, so put --resume after the prompt to mean "latest"',
  'usage.resume_conflict': 'give only one of --resume, --continue and the resume command',
  'usage.resume_with_no_session': 'a session cannot be resumed with --no-session',
  'usage.unexpected_argument': 'unexpected argument; a prompt needs -p (or the exec command)',
  'usage.empty_prompt': 'the prompt is empty',
  'usage.prompt_needs_input':
    'no prompt was given: pass it after -p, or pipe it in on standard input',
  'usage.prompt_too_large': 'the prompt is larger than {limit} bytes',
  'usage.bad_stdin':
    'the prompt on standard input is not valid text (UTF-8 without NUL characters)',
  'usage.stdin_read': 'standard input could not be read',

  // ---- cli.toml
  'config.syntax': 'cli.toml is not valid TOML (line {line}, column {column})',
  'config.unknown_key': 'cli.toml: unknown setting "{key}"',
  'config.unknown_key_plain': 'cli.toml: an unknown setting (its name is not shown)',
  'config.secret_key':
    'Secrets cannot be written in cli.toml. The relay token comes from relay.json or from FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN.',
  'config.wrong_type': 'cli.toml: the value of "{key}" is not valid',
  'config.out_of_range': 'cli.toml: the value of "{key}" is out of range ({min} to {max})',
  'config.secret_value': 'cli.toml: the value of "{key}" looks like a secret and was not accepted',
  'config.unsafe_file':
    'cli.toml is writable by other users or owned by someone else, so it is not used',
  'config.not_regular': 'cli.toml is not a regular file',
  'config.too_large': 'cli.toml is larger than {limit} KiB',
  'config.not_text': 'cli.toml is not valid text (UTF-8 without NUL characters)',
  'config.io': 'cli.toml cannot be read',
  'config.too_deep': 'cli.toml is nested too deeply',
  'config.dangling':
    'cli.toml is a link to a file that does not exist, so the defaults are used (limits and protected paths included)',
  'config.user_rules':
    'permissions.toml (your own rules, in the configuration directory) has a problem, so nothing was run: {problem}',
  'config.bad_env_dir':
    'the environment variable {name} must be an absolute path (not relative, not starting with ~)',
  'config.dir_in_workspace':
    'the Frapto {what} directory is inside the working directory, where the project could change it; start frapto from another directory or point FRAPTO_HOME elsewhere',
  'config.group_writable':
    'cli.toml is writable by its group; only you should be able to change it',
  'config.passthrough_secret':
    'shell.env_passthrough passes {name} to every command; its name looks like a secret',
  'config.passthrough_frapto':
    'shell.env_passthrough lists {name}; FRAPTO_* variables are never passed on',
  'config.passthrough_dangerous':
    'shell.env_passthrough passes {name}, which can change how programs load code',

  // ---- warnings from setting up a run
  'warn.no_session':
    'Running with --no-session: nothing is saved, and /undo is not available in this run.',
  'warn.journal_failed':
    'The undo journal could not be opened: /undo is not available in this session.',
  'warn.project_cli_toml':
    'This project has .frapto/cli.toml. It is ignored: only your own cli.toml in the user configuration folder is read.',
  'warn.home_root':
    'The working directory is your home directory or contains it. Files there can include secrets and dotfiles; start frapto in a project directory.',
  'warn.project_allow_ignored':
    '{count} allow rule(s) in .frapto/permissions.toml are ignored: this project is not trusted yet (trust cannot be given with -p).',
  'warn.rules_problem': 'Permission rules: {problem}',
  'warn.session_problem': 'Session: {problem}',
  'warn.env_relay':
    'The relay comes from FRAPTO_RELAY_URL and is not on this machine: prompts and file contents are sent to {host}',
  'warn.instructions_untrusted':
    'Instructions in this project (FRAPTO.md or AGENTS.md) are not used: the project is not trusted yet.',
  'warn.instructions_skipped': 'Instructions: {problem}',
  'warn.full_auto_flag':
    '--approval full-auto: commands and edits run without asking, except those that always need a confirmation (these are denied in -p).',
  'warn.full_auto_config':
    'cli.toml sets approval = "full-auto", which -p does not use unless you pass --approval full-auto. Using auto-edit.',
  'warn.relay': 'Relay: {problem}',

  // ---- the relay is not usable (the fixed English text of the relay client goes into {message})
  'relay.not_running': '{message}',
  'relay.unhealthy': '{message}',
  'relay.unsupported_version': '{message}',
  'relay.insecure_url': '{message}',
  'relay.bad_file': '{message}',
  'relay.bad_env': '{message}',
  'relay.not_a_relay': '{message}',

  // ---- errors
  'error.unexpected': 'unexpected failure: {message}',
  'error.session': 'session: {message}',
  'error.checkpoint': 'checkpoint: {message}',
  'error.interrupted': 'interrupted',

  // ---- -p
  'print.stop.max_tool_calls': 'stopped: the limit of tool calls for one turn was reached',
  'print.stop.budget': 'stopped: the token or time budget is used up',
  'print.stop.length': 'the answer was cut off: the model reached its output limit',
  'print.stop.content_filter': 'the answer was withheld by the provider content filter',
  'print.stop.error': 'stopped: the request failed',
  'print.stop.aborted': 'stopped: interrupted',
  'print.denied':
    '{count} action(s) were denied because -p cannot ask for approval; use --approval auto-edit or full-auto to allow more.',

  // ---- /undo
  'undo.disabled':
    'There is no undo in this session (it was started with --no-session, or the journal could not be opened).',
  'undo.nothing': 'There is nothing to undo.',
  'undo.turn_in_progress': 'Turn {turn} is still running. Try again when it has finished.',
  'undo.done': 'Undid turn {turn}.',
  'undo.partial': 'Turn {turn} was only partly undone.',
  'undo.restored': 'restored: {path}',
  'undo.removed': 'removed: {path}',
  'undo.unchanged': 'already as before: {path}',
  'undo.conflict': 'not undone: {path} ({reason})',
  'undo.reason.modified_after': 'it was changed after the agent wrote it',
  'undo.reason.missing': 'it is gone',
  'undo.reason.unsafe_path': 'the path is not allowed',
  'undo.reason.needs_confirmation': 'it needs your confirmation',
  'undo.reason.backup_unusable': 'the saved copy is unusable',
  'undo.reason.io_error': 'the file system refused',
  'undo.shell_ran': 'A shell command ran in this turn. What it did is NOT undone.',
  'undo.outside': 'outside the project: {path} ({status})',
  'undo.outside_left': 'left as it is',
  'undo.outside_restored': 'restored',
  'undo.outside_removed': 'removed',
  'undo.outside_unchanged': 'already as before',

  // ---- --help
  'help.text': [
    'frapto {version} - a terminal coding agent that talks to your Frapto relay',
    '',
    'Usage:',
    '  frapto                          interactive mode (not available yet)',
    '  frapto -p <prompt>              run one request and print the answer',
    '  frapto exec <prompt>            the same as -p',
    '  echo <prompt> | frapto -p       read the prompt from standard input (at most 1 MiB)',
    '  frapto resume [id]              resume a session (default: the latest of this project)',
    '',
    'Options:',
    '  -p, --print                     non-interactive mode',
    '      --output-format <text|json> output of -p (default: text)',
    '      --approval <mode>           suggest | auto-edit | full-auto (default: suggest)',
    '      --route <name>              the relay route to use (default: frapto/auto)',
    '      --cwd <dir>                 the project directory (default: the current directory)',
    '      --resume [id], --continue   resume the latest or the given session',
    '      --max-tool-calls <n>        tool calls per turn, 1 to 50',
    '      --no-session                save nothing (and there is no /undo)',
    '      --verbose                   relay and tool details on standard error',
    '      --debug                     show error details (secrets stay hidden)',
    '  -v, --version                   print the version',
    '  -h, --help                      print this help',
    '',
    'In -p mode an action that needs approval is denied, and the model is told so.',
    'The answer goes to standard output; warnings and errors go to standard error.',
    '',
    'The relay token is never taken from options. It comes from relay.json (FRAPTO_HOME) or from',
    'FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN. Settings: <config dir>/cli.toml. Language: FRAPTO_LANG=ja|en.',
    '',
    'Exit codes:',
    '    0  done',
    '    1  the run failed (also: the answer was withheld by the provider content filter)',
    '    2  the command line, cli.toml, permissions.toml or a directory setting is not valid; nothing was run',
    '    3  no usable relay (start it with: frapto-relay serve), or it went away',
    '    4  stopped by a limit (tool calls, tokens, time, or the model output limit)',
    '  130  interrupted (Ctrl-C); 143 for SIGTERM, 129 for SIGHUP',
  ].join('\n'),
} as const;
