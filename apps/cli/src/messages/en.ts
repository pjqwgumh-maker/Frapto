// SPDX-License-Identifier: Apache-2.0
//
// What the CLI says to a person, in English. ja.ts has the same keys and the same {placeholders}
// (messages.test.ts enforces it). A {placeholder} receives a value that is already safe to show: a fixed word, a
// number, or text that went through the redactor and the terminal sanitiser. Never put a secret in a param.
export const en = {
  // ---- command line
  'usage.hint': 'Run "frapto --help" for usage.',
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
  'usage.app_server_conflict': 'option {name} cannot be used with the app-server command',
  'usage.app_server_only': 'option {name} is only for the app-server command',
  'usage.bad_max_sessions': 'option {name} must be a whole number from 1 to {max}',
  'usage.bad_approval_timeout':
    'option {name} must be a whole number of seconds from {min} to {max}',
  'usage.bad_parent_pid': 'option {name} must be a process id (a positive whole number)',

  // ---- cli.toml
  'config.syntax': 'cli.toml is not valid TOML (line {line}, column {column})',
  'config.unknown_key': 'cli.toml: unknown setting "{key}"',
  'config.unknown_key_plain': 'cli.toml: an unknown setting (its name is not shown)',
  'config.secret_key':
    'Secrets cannot be written in cli.toml. The relay token comes from relay.json or from FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN.',
  'config.secret_key_named':
    'Secrets cannot be written in cli.toml ("{key}" looks like the name of a secret). Pass a secret by the name of an environment variable (env_passthrough), not as a literal. The relay token comes from relay.json or from FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN.',
  'config.hard_linked':
    'cli.toml has more than one name (a hard link), so it could be changed from somewhere else, and it is not used; keep a single copy in your own configuration directory',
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
  'config.context_combination':
    'cli.toml: the [context] settings do not fit together. Compaction keeps the newest part of the conversation and a summary, and both have to fit in 60% of window_tokens: make window_tokens larger, or keep_recent_tokens or summary_max_tokens smaller',
  'config.sandbox_combination':
    'cli.toml: the [mcp] settings ask for a required sandbox, but a server has sandbox = "off" (remove that line, or set the sandbox mode to "auto" and require_sandbox to false)',
  'config.in_workspace':
    'cli.toml is, or links to, a file inside the working directory, where the project could change it, so it is not used; keep your settings in your own configuration directory',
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
  'warn.summarizer_route_unknown':
    'cli.toml [context] summarizer_route "{route}" is not in the relay\'s model list (aliases are not listed, so it may still work). If it does not, a compaction fails and the conversation goes on without one.',
  'warn.home_root':
    'The working directory is your home directory or contains it. Files there can include secrets and dotfiles; start frapto in a project directory.',
  'warn.media_on':
    "Media generation is ON ([media] enabled = true): generate_image and generate_video cost money. Every call asks you first (even in full-auto) and shows its cost limit (at most ${image} per image, ${video} per video). This session may spend at most ${session} in all, counted at each call's limit and kept in memory for this frapto process (it survives /new, /resume and /trust; closing frapto and starting it again begins at 0). Files are saved only in {dir}/ inside the project and never replace a file.",
  'warn.sandbox_none':
    'The shell sandbox ([sandbox] mode = "auto") is not available here (reason: {reason}): shell commands run WITHOUT a sandbox, and every result says so.',
  'warn.sandbox_required_none':
    'The shell sandbox is required ([sandbox] mode = "required") but is not available (reason: {reason}): run_command will refuse to run anything.',
  'warn.mcp_not_sandboxed':
    'MCP server "{server}" is not sandboxed: it runs with your full user rights (network, ~/.ssh and your other files). Its tool calls are always confirmed, but the server process itself is not confined. Set [sandbox] mode = "auto" or [mcp] require_sandbox = true to change that.',
  'warn.mcp_server_failed':
    'MCP server "{server}" did not start ({failure}); the session goes on without it.',
  'warn.mcp_tool_dropped': 'MCP server "{server}": tool {tool} was dropped ({reason}).',
  'warn.mcp_unnamed_tool': '(unnamed)',
  'warn.mcp_bad_server_name':
    'MCP: a server name is not usable (a-z, 0-9, _ and -, at most 24 characters); that server is not started.',
  'warn.mcp_duplicate_server':
    'MCP: a second server named "{server}" is ignored (the first one is used).',
  'warn.mcp_bad_server_config':
    'MCP server "{server}" has a number in its settings that is not usable and is not started.',
  'warn.mcp_too_many_servers': 'MCP server "{server}" is not started: at most {max} servers run.',
  'warn.mcp_tools_capped':
    'MCP server "{server}": {count} tools were dropped; at most {max} tools are used in all.',
  'warn.mcp_definitions_capped':
    'MCP server "{server}": {count} tools were dropped; at most {max} bytes of tool definitions are used in all.',
  'warn.mcp_tools_truncated':
    'MCP server "{server}" listed more tools than are used (at most {max} per server).',
  'warn.mcp_tool_blocked':
    'MCP server "{server}" is not what the session started with: {tools} cannot be called any more in this session (blocked, because the definition changed or the tool is gone). Start a new session to use the server as it is now.',
  'warn.mcp_reason.bad_shape': 'not a tool definition',
  'warn.mcp_reason.bad_name': 'the name is not usable',
  'warn.mcp_reason.schema_not_object': 'the arguments are not an object schema',
  'warn.mcp_reason.schema_too_big': 'the schema is too big',
  'warn.mcp_reason.schema_too_deep': 'the schema is nested too deeply',
  'warn.mcp_reason.schema_too_many_properties': 'the schema has too many properties',
  'warn.mcp_reason.external_ref': 'the schema refers to something outside itself',
  'warn.mcp_reason.not_json': 'the definition is not plain JSON',
  'warn.mcp_reason.collides_with_existing': 'another tool already has that name',
  'warn.mcp_reason.ambiguous': 'its name is too close to another tool of the server',
  'warn.mcp_note': 'MCP: {problem}',
  'warn.mcp_start_failed':
    'The MCP servers could not be started; the session goes on without them.',
  'warn.mcp_tool_refused':
    'MCP tool "{name}" could not be added to the session and is not available.',
  'tui.status.sandbox_off': 'Shell sandbox: off',
  'tui.status.sandbox_on': 'Shell sandbox: {kind}, network not blocked',
  'tui.status.sandbox_on_cut':
    'Shell sandbox: {kind}, network off; host unix sockets outside /run and /tmp may stay reachable',
  'tui.status.sandbox_none': 'Shell sandbox: none (reason: {reason}), commands run without one',
  'tui.help.mcp': 'show the MCP servers: state, tools and sandbox',
  'tui.help.sandbox': 'show whether shell commands run in a sandbox, and why',
  'tui.status.mcp': 'MCP servers: {count} ({ready} ready, {other} not ready); see /mcp',
  'tui.status.mcp_blocked': 'MCP tools blocked: {count}; see /mcp',
  'tui.status.mcp_short': 'MCP {ready}/{count} ready',
  'tui.status.mcp_short_bad': 'MCP {ready}/{count} ready, {bad} need attention',
  'tui.mcp.none': 'No MCP servers are configured.',
  'tui.mcp.title': 'MCP servers: {count}',
  'tui.mcp.server': '  {name}: {state}, tools: {tools}',
  'tui.mcp.state.starting': 'starting',
  'tui.mcp.state.ready': 'ready',
  'tui.mcp.state.idle': 'idle',
  'tui.mcp.state.reconnecting': 'reconnecting',
  'tui.mcp.state.failed': 'failed',
  'tui.mcp.state.disabled': 'disabled',
  'tui.mcp.state.unknown': 'unknown',
  'tui.mcp.dropped': '    not added: {count}',
  'tui.mcp.blocked': '    blocked: {count} (their definition changed since they were approved)',
  'tui.mcp.failure': '    failed: {code}',
  'tui.mcp.failure.start_failed': 'the server could not be started ({code})',
  'tui.mcp.failure.startup_timeout': 'the server did not answer in time ({code})',
  'tui.mcp.failure.protocol': 'the server spoke a protocol that was not understood ({code})',
  'tui.mcp.failure.crashed': 'the server stopped unexpectedly ({code})',
  'tui.mcp.failure.sandbox_required': 'the sandbox is required and is not available ({code})',
  'tui.mcp.failure.aborted': 'the start was cancelled ({code})',
  'tui.mcp.detail': '    sandbox: {sandbox}; working directory: {cwd}',
  'tui.mcp.sandbox.active': 'active',
  'tui.mcp.sandbox.none': 'none',
  'tui.mcp.sandbox.off': 'off',
  'tui.mcp.cwd.private': 'private',
  'tui.mcp.cwd.project': 'project',
  'tui.mcp.unsandboxed':
    '    not sandboxed: the server runs with your full user rights and network',
  'tui.sandbox.note_off': 'Shell commands run with your full user rights.',
  'tui.sandbox.note_active':
    'The sandbox narrows what shell commands can reach; it does not make a command safe.',
  'tui.sandbox.note_none': 'Nothing limits what shell commands can reach; approve them with care.',
  'tui.sandbox.note_refuse': 'Shell commands are refused until a sandbox is available.',
  'tui.sandbox.mcp': 'MCP servers have their own sandbox state; see /mcp.',
  'tui.approval.external':
    'external tool (untrusted): it comes from an MCP server and is asked every time',
  'tui.status.sandbox_refuse':
    'Shell sandbox: required but none (reason: {reason}), commands are refused',
  'warn.project_allow_ignored':
    '{count} allow rule(s) in .frapto/permissions.toml are ignored: this project is not trusted yet (trust cannot be given with -p).',
  'warn.project_allow_ignored_ask':
    '{count} allow rule(s) in .frapto/permissions.toml are ignored: this project is not trusted yet. Type /trust to review them and decide.',
  'warn.rules_problem': 'Permission rules: {problem}',
  'warn.session_problem': 'Session: {problem}',
  'warn.env_relay':
    'The relay comes from FRAPTO_RELAY_URL and is not on this machine: prompts and file contents are sent to {host}',
  'warn.instructions_untrusted':
    'Instructions in this project (FRAPTO.md or AGENTS.md) are not used: the project is not trusted yet.',
  'warn.instructions_untrusted_ask':
    'Instructions in this project (FRAPTO.md or AGENTS.md) are not used: the project is not trusted yet. Type /trust to review them and decide.',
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
  'print.stop.context_full':
    "stopped: the conversation no longer fits the model's context window and could not be compacted. Start a new conversation, or check [context] window_tokens in cli.toml",
  'print.stop.length': 'the answer was cut off: the model reached its output limit',
  'print.stop.content_filter': 'the answer was withheld by the provider content filter',
  'print.stop.error': 'stopped: the request failed',
  'print.stop.aborted': 'stopped: interrupted',
  'print.mcp_waiting':
    'waiting for the MCP servers to start (the run goes on when they are up or have failed)...',
  'print.denied':
    '{count} action(s) were denied because -p cannot ask for approval; use --approval auto-edit or full-auto to allow more.',

  'print.token_env_refused':
    'FRAPTO_RELAY_TOKEN was refused. If the relay was restarted with a new token, start frapto again with the new one: a token from the environment cannot be refreshed while the program runs.',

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
  'undo.history_kept':
    'The files are restored, but the conversation could not be reloaded from the session file. The model may still see turn {turn}; start a new session if that matters.',
  'undo.history_effects':
    'The conversation still contains turn {turn}: a command ran or a file outside the project was left, so what the turn did is still in effect and the model keeps knowing about it. Files that could be restored were.',
  'undo.shell_ran': 'A shell command ran in this turn. What it did is NOT undone.',
  'undo.outside': 'outside the project: {path} ({status})',
  'undo.outside_left': 'left as it is',
  'undo.outside_restored': 'restored',
  'undo.outside_removed': 'removed',
  'undo.outside_unchanged': 'already as before',

  // ---- interactive mode (the terminal UI)
  'usage.app_server_needs_streams':
    'frapto app-server needs standard input and output to speak the protocol; start it through the frapto command.',
  'usage.tui_needs_terminal':
    'Interactive mode needs a terminal (standard input and output must both be one). Use "frapto -p <prompt>" for a single, non-interactive request.',
  'tui.welcome': 'frapto {version}   {cwd}',
  'tui.hint': 'Ask for a change, or type /help. Enter sends; \\ then Enter adds a line.',
  'tui.session': 'session {id}',
  'tui.resumed': 'Resumed session {id} ({messages} messages).',
  'tui.new_session': 'New session {id}. The previous one is kept and can be resumed with /resume.',
  'tui.new_session_none': 'New conversation. Nothing is saved in this mode.',
  'tui.state.running': 'running',
  'tui.state.waiting': 'waiting',
  'tui.state.done': 'done',
  'tui.state.failed': 'failed',
  'tui.state.declined': 'declined',
  'tui.state.blocked': 'blocked',
  'tui.queued': 'queued: {text}',
  'tui.queue_full': 'Too many queued messages. Wait for the turn to finish.',
  'tui.input_truncated': 'The message is too long; the rest was cut.',
  'tui.status.busy': 'Ctrl-C stops the turn',
  'tui.status.ctrl_c_again': 'Ctrl-C again to quit',
  'tui.status.compacting': 'Ctrl-C cancels the compaction',
  'tui.status.idle': 'Enter sends   / commands   Ctrl-D quits',
  'tui.status.queue': '{count} queued',
  'tui.status.tokens': '{tokens} tokens',
  'tui.status.elapsed': '{seconds}s',
  'tui.status.estimated': 'about {tokens} tokens',
  'tui.retrying':
    'The answer broke off and is being requested again ({reason}). Text above this line may repeat.',
  'tui.stopped': 'Stopped.',
  'tui.stop.max_tool_calls':
    'Stopped: the limit of tool calls for one turn was reached. Send a message to continue.',
  'tui.stop.budget': 'Stopped: the token budget was reached.',
  'tui.error.stream_dropped': 'The connection to the relay broke while the answer was coming in.',
  'tui.error.stream_idle': 'The relay stopped sending the answer.',
  'tui.error.stream_first_byte': 'The relay did not start answering in time.',
  'tui.error.stream_invalid': 'The relay sent an answer that cannot be read.',
  'tui.error.stream_too_large': 'The answer is larger than the limit.',
  'tui.error.stream_incomplete': 'The answer ended before it was complete.',
  'tui.error.stream_total_timeout': 'The answer took longer than the time allowed for it.',
  'tui.error.relay_http': 'The relay refused the request.',
  'tui.error.relay_network':
    'The relay cannot be reached. Start it with "frapto-relay serve", then send your message again.',
  'tui.error.session_log':
    'The session file cannot be written, so this session stops. Start a new one with /new.',
  'tui.error.hook_failed': 'The undo checkpoint could not be made, so the turn did not start.',
  'tui.error.internal': 'An internal error stopped the turn.',
  'tui.detail.output_limit': 'The answer was cut off: the model reached its output limit.',
  'tui.detail.content_filter': 'The answer was withheld by the provider content filter.',
  'tui.detail.tool_call_limit':
    'Stopped: the limit of tool calls for one turn was reached. Send a message to continue.',
  'tui.detail.token_budget': 'Stopped: the token budget was reached.',
  'tui.detail.wall_clock': 'Stopped: the time limit for one turn was reached.',
  'tui.detail.context_full':
    'Stopped: the conversation no longer fits in the model context. Try /compact or /new, or check [context] window_tokens in cli.toml.',
  'tui.error.unknown_outcome': 'The relay may already have received the request.',
  'tui.cmd.busy': 'Wait for the turn to finish (or press Ctrl-C), then try again.',
  'tui.cmd.unknown': 'Unknown command /{name}. Type /help for the list.',
  'tui.cmd.approval_current': 'Approval mode: {mode}',
  'tui.cmd.approval_usage':
    'Use /approval suggest, /approval auto-edit or /approval full-auto confirm.',
  'tui.cmd.full_auto_confirm':
    'full-auto runs commands and edits files without asking. To turn it on, type: /approval full-auto confirm',
  'tui.cmd.approval_set': 'Approval mode is now {mode}.',
  'tui.cmd.route_current': 'Route: {route}',
  'tui.cmd.route_usage': 'Use /route <name>: printable characters, no spaces, at most 100.',
  'tui.cmd.route_set': 'Route is now {route} for the next turn.',
  'tui.cmd.failed': 'The command failed: {problem}',
  'tui.help.title': 'Commands',
  'tui.help.help': 'show this list',
  'tui.help.new': 'start a new session (the screen stays)',
  'tui.help.resume': 'pick an earlier session of this project',
  'tui.help.undo': 'undo the files of the last turn (not shell commands)',
  'tui.help.approval': 'show or set when to ask before acting',
  'tui.help.route': 'show or set the relay route',
  'tui.help.status': 'show the session, route and settings',
  'tui.help.trust': 'review what this project asks you to trust, and decide',
  'tui.help.exit': 'leave (Ctrl-D on an empty line does the same)',
  'tui.help.keys':
    'Enter sends   \\ then Enter: new line   Up/Down: earlier messages   Ctrl-C: stop, again: quit',
  'tui.help.compact':
    'Summarise the earlier conversation to free room (add words to say what to keep)',
  'tui.compact.started': 'compacting...',
  'tui.compact.done': 'compacted {before} {arrow} {after} tokens',
  'tui.compact.elided': 'trimmed old tool results, {before} {arrow} {after} tokens',
  'tui.compact.failed_continued': 'compaction failed ({code}): continuing',
  'tui.compact.failed_elided': 'compaction failed ({code}): trimming old tool results instead',
  'tui.compact.failed_stopped': 'compaction failed ({code}): the turn stopped',
  'tui.compact.nothing': 'nothing to compact yet: the conversation is still short',
  'tui.compact.aborted': 'compaction cancelled: the conversation is unchanged',
  'tui.compact.focus_cut': 'The focus was shortened to {max} characters.',
  'tui.status.context': 'Context: about {used} of {window} tokens ({percent}%)',
  'tui.status.window_default':
    "The window is the built-in default. Set [context] window_tokens in cli.toml to your model's real context length.",
  'tui.status.compactions': 'Summaries in this session: {count}',
  'tui.status.elisions': 'Old tool results trimmed (not stored with the session): {count}',
  'tui.status.auto_off':
    'Automatic compaction is off ([context] auto_compact); /compact still works.',
  'tui.status.session': 'Session: {id}',
  'tui.status.no_session': 'Session: none (nothing is saved)',
  'tui.status.mode': 'Approval: {mode}   Route: {route}',
  'tui.status.undo_on': 'Undo: available',
  'tui.status.undo_off': 'Undo: not available in this session',
  'tui.status.project_trusted': 'Project settings: trusted',
  'tui.status.project_untrusted':
    'Project settings: not trusted (project permission rules are ignored)',
  'tui.status.tainted':
    'Automatic approval is paused: the conversation contains output from outside.',
  'tui.approval.title': 'Approval needed',
  'tui.approval.allow_once': 'allow once',
  'tui.approval.deny': 'deny',
  'tui.approval.always': 'always allow',
  'tui.approval.hazards': '{count} hidden or control characters in this action (shown escaped)',
  'tui.approval.non_ascii': '{count} non-ASCII characters; check that they are what you expect',
  'tui.approval.incomplete': 'The preview is incomplete, so this cannot be remembered.',
  'tui.approval.more': '{count} more lines not shown',
  'tui.approval.hidden_lines': '... {count} lines hidden ...',
  'tui.approval.truncated':
    'Only part of this is shown, so it cannot be remembered. Press v to read all of it.',
  'tui.approval.view_full': 'view all',
  'tui.approval.view_back': 'back to the question',
  'tui.approval.scroll': 'Up/Down PgUp/PgDn Home/End scroll',
  'tui.approval.position': 'rows {from}-{to} of {total}',
  'tui.approval.sr_view': 'Press v to read all of it.',
  'tui.speaker.you': 'You:',
  'tui.speaker.assistant': 'Assistant:',
  'tui.trust.none': 'Nothing in this project is waiting for trust.',
  'tui.trust.title': 'Trust this project?',
  'tui.trust.project': 'These allow rules would apply WITHOUT asking (.frapto/permissions.toml):',
  'tui.trust.instructions': 'These files would be sent to the model as instructions:',
  'tui.trust.file': '{label}   {bytes} bytes',
  'tui.trust.file_cut': '{label}   {bytes} bytes (only the start was read)',
  'tui.trust.hidden': '{count} hidden or control characters in this file (shown escaped)',
  'tui.trust.digest':
    'Trust is for exactly this content (sha256 {digest}...). If it changes, you are asked again.',
  'tui.trust.yes': 'trust it',
  'tui.trust.no': 'do not trust',
  'tui.trust.read_all': 'Read all of it first: press v, then scroll to the end.',
  'tui.trust.sr': 'Trust this project? Nothing is trusted unless you press y.',
  'tui.trust.sr_keys': 'Press y to trust it, or n to leave it untrusted.',
  'tui.trust.done':
    'Trusted. The session was opened again with the project settings in effect (the conversation is kept).',
  'tui.trust.declined': 'Not trusted. Nothing was recorded.',
  'tui.approval.sr': 'Approval needed. {tool}.',
  'tui.approval.sr_keys_always': 'Press y to allow once, n to deny, or a to always allow.',
  'tui.approval.sr_keys': 'Press y to allow once or n to deny.',
  'tui.approval.denied': 'You declined {tool}.',
  'tui.undo.confirm': '{path} is a protected file ({flags}). Restore it? y yes   n no (Enter = no)',
  'tui.undo.outside':
    '{path} is outside the project ({flags}). Restore it? y yes   n no (Enter = no)',
  'tui.undo.running': 'Undoing the last turn ...',
  'tui.picker.title': 'Earlier sessions of this project',
  'tui.picker.empty': 'There are no earlier sessions to resume.',
  'tui.picker.keys': 'Up/Down choose   Enter resume   Esc cancel',
  'tui.picker.no_preview': '(no message)',
  'tui.notice.error': 'Error',
  'tui.notice.warn': 'Warning',
  'tui.partial': 'The answer was cut off here.',
  'tui.bye': 'Goodbye.',

  // ---- --help
  'help.text': [
    'frapto {version} - a terminal coding agent that talks to your Frapto relay',
    '',
    'Usage:',
    '  frapto                          interactive mode',
    '  frapto -p <prompt>              run one request and print the answer',
    '  frapto exec <prompt>            the same as -p',
    '  echo <prompt> | frapto -p       read the prompt from standard input (at most 1 MiB)',
    '  frapto resume [id]              resume a session (default: the latest of this project)',
    '  frapto app-server               serve a desktop client over standard input and output (JSON-RPC)',
    '      [--max-sessions <1-8>] [--approval-timeout <10-3600 s>] [--parent-pid <pid>]',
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
    '    4  stopped by a limit (tool calls, tokens, time, the model output limit, or the context window)',
    '  130  interrupted (Ctrl-C); 143 for SIGTERM, 129 for SIGHUP',
  ].join('\n'),
} as const;
