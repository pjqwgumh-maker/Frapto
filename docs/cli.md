# Frapto CLI

`frapto` is a terminal coding agent. It reads and edits the files of a project, runs commands, and talks to a language
model **only through your own Frapto relay** (`frapto-relay serve`). It asks before it changes anything unless you tell
it not to. Read [Security model and limits](#security-model-and-limits) before you use `full-auto`: the CLI is a guard
rail for a helpful tool, not a sandbox.

The design of the interactive screen is in [cli-tui-design.md](cli-tui-design.md).

Status: Phase 3a. The code and the automated tests are complete; the manual acceptance on real terminals, real
providers and other operating systems has **not** been done (see
`docs/superpowers/plans/2026-12-25-frapto-cli-phase-3a-followups.md`, which lists what is UNVERIFIED). Nothing is
published to npm.

## Install and start

Requirements: Node.js 22.12 or newer, and a running relay.

```
pnpm install --frozen-lockfile
pnpm build:cli                         # apps/cli/dist/frapto.mjs, one file with everything bundled in
node apps/cli/dist/frapto.mjs --version
```

[Install and build](#install-and-build) below says what the build guarantees and why nothing is published yet. The
package name `frapto` and the command are placeholders until the owner decides (see the follow-ups document).

The CLI needs a relay. Start one (`frapto-relay serve`, see [quickstart.md](quickstart.md)); the CLI finds it by itself
through the `relay.json` that the relay writes into its run directory (`FRAPTO_HOME` or the platform directories), or
you name another relay with the environment variables `FRAPTO_RELAY_URL` and `FRAPTO_RELAY_TOKEN`. The token is never
taken from an option, from `cli.toml` or from a file inside the project. Without a usable relay the command exits with
code 3 and says how to start one. There is no mode that works without a relay (see
[Standalone mode](#standalone-mode)).

The model name the CLI asks for is the **route** (`frapto/auto` by default: the relay's own default chat route).
`--route <name>` or `route = "..."` in `cli.toml` picks another route of that relay.

## Ways to run it

| Command                           | What it does                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `frapto`                          | interactive mode (the [TUI](#tui)); needs a terminal on standard input and output                 |
| `frapto -p "prompt"`              | one request, the answer on standard output, then exit ([Scripting](#scripting--p))                |
| `frapto exec "prompt"`            | the same as `-p`                                                                                   |
| `echo "prompt" \| frapto -p`      | the prompt from standard input (at most 1 MiB)                                                     |
| `frapto --resume [id]`, `--continue`, `frapto resume [id]` | continue the latest session of this project, or the given one |
| `frapto app-server [--max-sessions n] [--approval-timeout s] [--parent-pid pid]` | the [app-server](#app-server-process): JSON-RPC lines on standard input and output, for a program that drives frapto |
| `--no-session`                    | save nothing: no session file and no `/undo`                                                       |
| `--cwd <dir>`                     | the project directory (default: the current directory); it becomes the workspace                   |
| `--route <name>`                  | the relay route                                                                                    |
| `--approval <mode>`               | `suggest`, `auto-edit` or `full-auto` (see below)                                                  |
| `--max-tool-calls <n>`            | tool calls per turn, 1 to 50                                                                       |
| `--verbose`, `--debug`            | details on standard error (secrets stay hidden)                                                    |

`frapto --help` prints the same list and the exit codes. The tools the model has are: `read_file`, `list_dir`, `glob`,
`grep`, `write_file`, `edit_file` and `run_command`. There is no web access, no MCP and no sub-agent in this version.

## Approval modes

Every tool call goes through one permission decision. The mode only sets the default for what no rule decides.

| Mode               | Reading files in the workspace | Writing or editing files in the workspace | Running a command                        |
| ------------------ | ------------------------------ | ----------------------------------------- | ---------------------------------------- |
| `suggest` (default)| allowed                        | asks                                      | asks                                     |
| `auto-edit`        | allowed                        | allowed                                   | asks                                     |
| `full-auto`        | allowed                        | allowed                                   | allowed, unless the text of the command cannot be read or is flagged (below) |

What asks **in every mode**, `full-auto` included, and cannot be turned into "allow" by a project file or by an allow
rule: for the **file tools**, a path outside the workspace or a symbolic link that leaves it, `.git` internals, `.env`
files, and a write to a file that makes something run later (`package.json`, `Makefile`, `Dockerfile`,
`.frapto/permissions.toml`, shell start-up files and similar). For **commands**, the engine reads the text and asks
about: a word, redirection target or wildcard that names or can reach a credential file, Frapto's own files (relay
token, settings, trust list, audit log) or `/proc`, `/sys` and `/dev/fd` (`cat ~/.local/*/frapto/run/*` asks, so does
`base64 /proc/$PPID/environ`); a redirection or `tee`, `touch`, `cp`, `mv`, `ln`, `install`, `mkdir`, `dd of=`,
`sed -i`, `sort -o`, `tar`, `curl -o` ... that writes **outside the working directory** (or to a place it cannot work
out, `> $OUT`); the same kinds of write to `package.json`, a `Makefile`, a `Dockerfile` and the like; a command it
cannot read (an unbalanced quote, `$'...'`, a command word built at run time, too much text, hidden characters); a
command it considers destructive or risky; every command on Windows. A small built-in list of commands is **denied**
outright (for example `rm -rf /`, fork bombs).

That is text matching, not a guarantee. The checks follow `cd`, `~`, `$HOME`, quote splitting (`permis""sions.toml`),
`..`, wildcards, `sh -c` strings, `xargs` and `find -exec`. They do **not** see: what a program does with an argument
(`node build.js`, `python x.py`, `make`, `npm test`), a path a program or an earlier command builds at run time, a
symbolic link inside the workspace (the file tools check links, the shell checks do not), a script the model wrote
and you let it run, `git` and package managers writing where their own configuration says. **A file written inside the
workspace by an allowed command and run later (`echo ... > build.sh; sh build.sh`) is not asked about**; only
`package.json`, `Makefile` and the other well-known files are, and what `make` or `npm` then runs from them is
best effort. Run `full-auto` only where you accept that.

In `-p` mode nobody can answer, so every action that would ask is **denied**, and the model is told so. `-p` never takes
`full-auto` from `cli.toml`: pass `--approval full-auto` on the command line, each time, if you mean it.

In the interactive mode `/approval full-auto confirm` switches up; there is no way to make `full-auto` the silent
default of the interactive mode other than `approval = "full-auto"` in your own `cli.toml`.

**`full-auto` is a best-effort text policy.** It decides from the text of the command. It runs what it can read and
finds harmless and asks about what it cannot read. It does not know what a script the model wrote earlier does, what an
alias or a shell function from a start-up file means, or what a program does with its arguments (`echo $(ls)` is
allowed; so is `node build.js`, whatever `build.js` contains). Nothing contains a command that is allowed: see
[Security model and limits](#security-model-and-limits).

## Configuration

Configuration lives in the **user** configuration directory, never in the project: `$FRAPTO_HOME/config` when
`FRAPTO_HOME` is set, otherwise `~/.config/frapto` (`$XDG_CONFIG_HOME/frapto`) on Linux, `~/Library/Application
Support/Frapto` on macOS and `%APPDATA%\Frapto` on Windows (the rules of the relay, so both find the same place). The
data directory (sessions, undo journal, audit log, trust list) is next to it. Both must be absolute and outside the
workspace; otherwise the command exits with 2.

### `cli.toml`

```toml
route = "frapto/auto"          # the relay route
approval = "suggest"           # suggest | auto-edit | full-auto
language = "auto"              # auto | ja | en  (FRAPTO_LANG=ja|en overrides)

[limits]                       # may lower the built-in limits, never raise them
max_tool_calls_per_turn = 50   # 1..50
max_total_tokens = 2000000     # 1..2,000,000 (session budget, an estimate where the relay gives no usage)
tool_result_max_chars = 30000  # 500..30,000

[shell]
timeout_ms = 120000            # 1,000..600,000: the default timeout of a command
env_passthrough = ["HTTPS_PROXY", "SSL_CERT_FILE"]   # more variables for commands (see below)

[paths]
protected = ["~/work/secrets"]  # more places the file tools never read or write

[context]                      # see "Context compaction"
window_tokens = 128000         # 1..2,000,000: set it to the real context length of your model
trigger_ratio = 0.8            # 0.5..0.9: compact automatically above this share of the window
summarizer_route = ""          # "" = the conversation's own route; a cheaper route is a good choice
summary_max_tokens = 2000      # 200..8,000: the most a summary may use
keep_recent_tokens = 0         # 0 = a quarter of the window: the newest part is never summarised
auto_compact = true            # false: only /compact compacts

[app_server]                   # only for `frapto app-server`; only this file can set it (a project cannot)
allow_trust_grant = false      # true: a client may record trust in a project's files (trust.grant). Leave it off
                               # unless you trust the client: it could otherwise trust a hostile project's rules
```

The file is strict on purpose. It must belong to you and must not be writable by everyone (a group-writable file is read
with a warning). A syntax error, an unknown key, a wrong type or a value out of range is an **error** (exit 2) that
names the key and never the value; there is no silent fall back to defaults, because a typo in a safety setting must
not become the default. A key that looks like a secret (`token`, `key`, `secret`, `password`, ...) is refused without
echoing it. For the same reason a `cli.toml` written for a later version can stop an older binary. The file is at most
64 KiB.

`env_passthrough` names variables (exactly, no patterns) that commands the model runs may see in addition to the small
allow-list (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`/`LC_*`, `TERM`, `TMPDIR`, `CI`, ...). Proxy variables and
`SSL_CERT_FILE` are not in the allow-list, so a command behind a corporate proxy needs them listed here. Names that look
like a secret or that change how programs load code (`LD_PRELOAD`, `NODE_OPTIONS`, ...) are accepted with a warning;
`FRAPTO_*` is never passed. This setting is read **only** from your own `cli.toml`.

#### `[media]`: image and video generation (off by default)

```toml
[media]
enabled = false                 # true adds the tools generate_image and generate_video (only your own cli.toml can)
output_dir = "generated"        # inside the project; files get a program-chosen name and never replace a file
image_model = "image"
video_route = "video"
image_max_cost_usd = 1.0        # sent with every image request as max_cost_usd
video_max_cost_usd = 5.0        # a video whose estimate is above it is refused before it is submitted
session_max_cost_usd = 10.0     # total for this PROCESS, counted at each call's limit (not its real price)
video_max_wait_ms = 600000
```

Every call asks you, in every approval mode, and "always allow" is never offered. The session total is kept in memory for
the running `frapto` process: it survives `/new`, `/resume` and `/trust`, and starts again at 0 when `frapto` is started
again. A paid request whose answer is lost, or that failed in a way that may come after the provider was called (any 5xx
except the few the relay raises before it does any work, 408, 52x), is counted and never sent again. The text the
provider sends back is treated like an MCP result: the session is marked as having read external content. See
[the relay tool API](tools.md) for what is saved and where.

### `permissions.toml`

Rules that allow or deny actions without asking. Two places: your own `permissions.toml` in the configuration directory
(always trusted: you wrote it), and `.frapto/permissions.toml` in a project.

```toml
[[allow]]
tool  = "run_command"
match = ["npm test", "git diff*", "git status"]

[[allow]]
tool  = "write_file"           # any other tool: path patterns, relative to the workspace
match = ["docs/**"]

[[deny]]
tool  = "run_command"
match = ["git push*"]

[[deny]]
tool  = "read_file"
match = ["**/*.pem"]
```

- A **command** pattern is matched against one whole segment of the command line (the line is split at `;`, `&&`, `|`
  and so on first, and every segment must be allowed). `*` is any run of characters; everything else is literal; there
  is no way to write a literal `*`. `git diff` does not match `git diff x`; `git diff*` does. Write patterns narrowly,
  like `sudoers`: `git diff*` also matches `git difftool`, `find *` matches `find . -delete`, `sort *` matches
  `sort -o file`.
- A **path** pattern uses the glob syntax of the `glob` tool (`*` stays inside one directory level, `**` crosses
  directories, `{a,b}`, `?`) and is matched against the real path (symbolic links resolved) relative to the workspace.
  A deny pattern `*.pem` matches only at the top level; write `**/*.pem` for every level.
- A rule file with any problem grants nothing (the allow rules of it are dropped and the problem is reported by line,
  never by quoting the file). At most 500 rules, 200 patterns per rule, 256 KiB.
- A built-in protection is never overridden by an allow rule: protected paths, credential files, flagged commands.
  A deny rule always wins over an allow rule.
- `allow` rules never lift the decisions listed under [Approval modes](#approval-modes) for a **project** file; only your
  own file can allow a risky command (and then only when every segment matches).

### Project files and trust

A project can ship `.frapto/permissions.toml` and the instruction files `FRAPTO.md` and `AGENTS.md`. They come from
whoever wrote the repository, not necessarily from you, so:

- the **allow** rules of the project file, and the text of the instruction files, are used only after you have trusted
  exactly that content; trust is the pair (real path of the project, SHA-256 of the bytes) recorded in
  `trusted-projects.json` in the data directory (mode 0600). One changed byte ends it.
- the **deny** rules of a project file always apply (a project may make itself stricter, never looser).
- the interactive mode asks through `/trust` ([Trust](#trust) below); `-p` cannot ask, so it ignores what is not trusted
  yet and says so on standard error. There is no `frapto trust` command and no flag that trusts a project.
- your own instructions go in `FRAPTO.md` in the configuration directory.

## Workspace boundary and protected paths

The **workspace** is the project directory (`--cwd`, default the current directory); a workspace that is or contains your home
directory gets a warning, and one that holds Frapto's own configuration or data directory is refused (exit 2). The file tools resolve every path to its real path first, following symbolic links one step at a
time, so a link that points out of the project is seen as outside. Outside the workspace, `.git` and `.env` ask in every
mode.

Some places are **protected**: the file tools refuse to read or write them at all, by any spelling and through any
symbolic or hard link, and no rule or mode lifts that: Frapto's own configuration, data and run directories (the
relay's token file, `cli.toml`, your permission rules, the trust list, the undo journal), `~/.ssh`, `~/.aws`,
`~/.gnupg`, `~/.config/gcloud`, `~/.config/gh`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`,
`~/.pypirc`, `~/.kube`, `/proc`, `/sys`, `/dev`, and whatever you add to `paths.protected`.

This protects the **file tools**. It does not protect you from a command: see below.

## Limits

| Limit                                     | Value                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------- |
| tool calls per turn                       | 50 (`--max-tool-calls`, `limits.max_tool_calls_per_turn` can lower it)                |
| session token budget                      | 2,000,000 (an estimate when the relay does not report usage, which it does not for streamed answers today) |
| one turn, wall clock                      | 1 hour                                                                                |
| `read_file`                               | 1 MiB per file, 2,000 lines by default, lines cut at 2,000 characters                 |
| `write_file` / `edit_file`                | files up to 2 MiB                                                                     |
| `grep`                                    | 200 matches, 20,000 files scanned, 10 s; a pattern that takes more than 2 s on one file is abandoned |
| `glob`                                    | 1,000 results                                                                         |
| one tool result sent to the model         | 30,000 characters (head and tail kept)                                                |
| `run_command`                             | default timeout 120 s, at most 600 s; 1 MiB of output kept (the tool never returns more than 1.5 MB, whatever the limit says) |
| the answer stream                         | the first byte within 300 s, then no silence longer than 90 s, and 20 minutes in all for one call, even while bytes keep arriving (none configurable); one retry for a dropped or silent stream, none after the 20 minutes |

A limit that stops a run ends it with exit code 4. `grep` and `read_file` show the file's text escaped, so what the model
sees is not always byte-exact; there is no ripgrep in the package (the search is built in), and tool calls run one after
another.

## Sessions and `/undo`

Every conversation is a **session**: an append-only JSON Lines file in the data directory (mode 0600), one writer at a
time (a second process on a session in use is refused). `--resume` or `/resume` brings one back; after a crash or a
`kill -9` the dangling tool calls of the last turn are closed with a synthetic result so the history is valid again.

Before the agent changes a file, its **file-level journal** keeps a byte-exact copy of the file. `/undo` (interactive
mode) restores the files the last turn changed, newest turn first, and shows a report. It is **not** a shadow Git
repository and it is **not** a general undo:

- **Changes made by commands are not undone.** What `run_command` did (a file a script wrote, `git commit`, `npm install`,
  `rm`, a database migration) is outside the journal. If a turn only ran commands, `/undo` still uses up a step and
  restores nothing.
- **The model forgets the undone turn.** After a full `/undo` the conversation no longer contains that turn (your
  request, its answers and tool calls), so the next request does not mention it; `--resume` shows the same history.
  Nothing else in the conversation is cut, however long it is. A turn that ran a command, or left a file outside the
  workspace, is **not** forgotten: its effects are still there, so it stays in the conversation, is not recorded as
  undone, and `/undo` says so. The step is still used up. If the conversation cannot be reloaded from the session
  file, `/undo` says that too, and the model may still see the turn.
- A file you edited yourself after the agent did is not overwritten silently: `/undo` reports the conflict and leaves it.
  A turn with a conflict blocks undoing the older ones.
- Writes outside the workspace are listed in the report and are not restored unless you confirm.
- The copies are byte-exact, so they can hold secrets that were in the file; they stay in the data directory (0700/0600)
  and are deleted after 30 days, beyond 100 sessions per project or 1 GiB in all.
- The journal is not authenticated: a command (same privileges as you) can alter it.
- `--no-session` keeps no journal.

## Context compaction

A model can only read so much at once (its **context window**). A long conversation grows toward that limit, so
Frapto **compacts** it: the oldest part is replaced by a short summary the model writes, and the newest part stays
as it is. It happens automatically before a request that would not fit comfortably (`trigger_ratio` of the window),
and on demand with `/compact`.

- **What is kept and what is summarised.** The newest messages (`keep_recent_tokens`, a quarter of the window by
  default) and your request of the current turn stay word for word; tool calls and their results are never split
  from each other. Everything older becomes one summary with four sections (goal, state, decisions, open items) and
  the files it touched. Old tool results can also be cut short ("elided") when a summary fails and the window is
  nearly full.
- **The summary is data, not instructions.** It is written by a model that has read your files and command output,
  so it can carry text an attacker planted there. Frapto checks its shape, removes secrets and control characters,
  fences it off and tells the main model that it is a record, not something to obey. The summary text is never
  printed to the terminal or to `-p` output: you see only sizes and codes (`✓ compacted 84k → 21k tokens`).
- **`window_tokens` is a setting you make.** The relay does not report the window of each route, so Frapto cannot
  know it. The default (128,000) is a guess: **set it to the real context length of your model or lower**. Too
  large a value only makes compaction come late (a request the model refuses as too big is then compacted on the
  spot); too small a value compacts more often than needed. `/status` says when the window is the default. The
  settings must also fit together: the kept part plus the summary have to be under 60% of the window, or the file is
  refused with a message that names no values.
- **`summarizer_route`.** The summary is made by a model call of its own. Empty means the route of the conversation;
  a cheaper route is a good choice, because the call reads a large part of the history. The name is a route (or
  `provider/model`) of your relay. At start Frapto asks the relay's model list once and warns if the name is not on
  it (aliases are not listed, so the warning can be wrong; it never stops the start, but when the relay does not
  answer the start waits up to 3 seconds for it, in `-p` too; with no `summarizer_route` nothing is asked). Only your
  own `cli.toml` is read: a `.frapto/cli.toml` in a project cannot change any of this, and is ignored with a warning.
  **This is a data-flow decision:** the summary is written from the whole conversation (your requests, the answers, and
  the output of every tool, file contents included; secrets are removed first, but nothing else is), and all of it is
  sent to the provider behind `summarizer_route`. Pick a route whose provider you trust with what the conversation
  has seen.
- **When compaction fails.** The conversation goes on as it was. Above 95% of the window an automatic failure is
  followed by cutting old tool results, and if that is not enough the turn stops with `context_full` (start a new
  conversation, `/compact`, or fix `window_tokens`). The summariser has its own timeout and its own token cap.
  Summariser tokens are counted in the session budget and in `usage`, those of a call whose summary was then not
  used included. If you lower `summary_max_tokens` later, a summary in an older session that is larger than the new
  limit is no longer believed: on `--resume` it is ignored with a warning ("a compaction record was ignored ... larger
  than the limit now set for summaries") and the whole history comes back, trimmed to the window.
- **`/compact [focus]`** (interactive). One summary of the idle conversation; it is not a turn. The optional focus
  (up to 500 characters of your own words, for example `/compact keep the names of the failing tests`) is passed to
  the summariser as your request, not as a rule; it cannot change the summariser's instructions. It is refused while a
  turn runs or an approval is pending. Ctrl-C cancels it and leaves the conversation as it was. With nothing old
  enough to summarise it says so and calls no model. `auto_compact = false` turns the automatic compaction off;
  `/compact` still works.
- **`-p`.** Automatic compaction is on. `--output-format json` adds `compactions` (summaries written in this run),
  `elisions` (times old tool results were cut instead; a summary and a cut are counted apart, as `/status` does) and
  `summarizer_usage` (`prompt_tokens`, `completion_tokens`, `estimated`: every summariser call of the run, the ones
  whose summary was rejected included) to the document; `version` stays 1 and nothing that was there changed.
  `usage` is the whole bill and includes the summariser, so what the conversation itself cost is `usage` minus
  `summarizer_usage`. With `--verbose` one line per compaction goes to standard error. A conversation that cannot be
  compacted enough stops with `stop_reason` `budget` and `stop_detail` `context_full`, and exit code 4. (`budget` is
  the existing reason for "a limit of tokens was reached"; it is kept so that version 1 documents keep their meaning,
  and `stop_detail` tells the two apart: `token_budget` or `context_full`.) A compaction that fails but lets the run
  go on does not change the exit code. Nothing is ever asked of you while it runs.
- **`/status`** shows the context size against the window, the summaries of this session (kept with the session) and,
  when there were any, the old tool results trimmed since the conversation was opened (not kept).
- **`/undo` after a compaction.** Undoing a turn that the summary already covers cannot take it out of the summary,
  so the summary is told that the turn was undone and the model treats it as not having happened. The files are
  restored as usual. `--resume` shows the same conversation. Undoing everything after the summary leaves the summary
  alone; that is not reported as a question without a reply.
- **Limits of this version.** The size of the conversation is an estimate (the relay reports usage only for some
  routes), the window is not discovered, and a summary loses detail by nature: what matters to you should be in your
  request or in a file.

## Security model and limits

Read this before you use `full-auto`, before you point the CLI at a repository you did not write, and before you put it
in a script. What the CLI does and does not protect, stated plainly:

- **The shell has your rights.** A command the model runs (`run_command`) runs as you, in `/bin/sh`, with your `HOME`.
  It can read and write everything you can: `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.netrc`, `~/.docker/config.json`,
  `~/.git-credentials`, and the relay's `relay.json`. The protected paths above stop the **file tools**; they do not
  stop a command. The engine asks before a command that names a credential file in plain text, but a command that
  builds its target at run time, or a script the model wrote earlier, is not something it can see through.
- **There is no sandbox.** No container, no seccomp, no network filter, no separate user. A sandbox is planned for Phase
  3b; until it exists nothing bounds a command that is allowed. A command can open a network connection, send a file
  anywhere and start a program that outlives it.
- **The relay token is full power.** The CLI talks to the relay with the same token as every other client of that relay
  (`relay.json`). The relay has no client keys or scopes yet, so the token is not limited to chat: a command that reads
  `relay.json` can use the relay's admin API, including the provider keys it stores. The CLI never prints or logs the
  token and keeps it out of command lines, out of the environment of commands, out of session files and out of error
  text, but an approved command run as you can still read the file the token is in.
- **`full-auto` is a best-effort text policy**, not a security boundary. It allows what it can read and judge harmless,
  and asks about the rest ([Approval modes](#approval-modes)). It can be wrong in both directions, and a program it
  allows (`npm test`, `make`, `node script.js`, `git`) can do anything its own code does. Use `suggest` or `auto-edit`
  for a repository you do not trust, and run `full-auto` only where you accept the damage a mistaken command can do
  (a throw-away checkout, a container or VM of your own).
- **Prompt injection is expected, not solved.** Everything the model reads from files, command output and the relay is
  **untrusted data**: the system prompt says so and each tool result is fenced in a marked block with a random boundary
  so text inside it cannot close the block. The screen never shows a control character from the model or from a file
  (see [What the screen never does](#what-the-screen-never-does)). The permission engine has a **taint** mechanism: a
  session that has taken in output of a tool marked `external` downgrades every automatic allow of a write, a command
  or a network call to an ask. **It engages once a result of an MCP tool (an `external` tool) is in the session:** the
  seven built-in tools are not `external`, so reading a poisoned file does not switch automatic approval off, but a
  result from an MCP server does, for the rest of the session. A resumed session (`--resume`, `/resume`, the
  app-server's `session.resume`) starts tainted when its history shows a call of an `mcp__` tool, and also when it was
  compacted (a summary may have swallowed such a result: it fails closed); an old session file is judged the same way.
  Besides that, the protection against a poisoned file is the permission decision itself (what asks in every mode,
  above) and your choice of mode; in `-p` mode (where nothing can ask) what would have asked is denied.
- **Destructive or surprising actions are asked about or denied, as far as the text shows it.** `rm -rf`, `git push
  --force`, `sudo`, `curl | sh`, a redirection or `tee` outside the workspace and the like ask (or are denied) in
  every mode, and no project file can turn that off. The list of what the engine cannot see is in
  [Approval modes](#approval-modes). An approval you give names a fixed description, never the model's own words.
- **The environment of the CLI is readable by the same user.** `/proc/<pid>/environ` of the CLI holds the relay token
  when you passed it as `FRAPTO_RELAY_TOKEN`; any other process of your user can read it, and a command that spells
  the path in a way the engine cannot see through could too. Prefer `relay.json` (a 0600 file) to the environment
  variable, and note that `NODE_OPTIONS=--report-on-fatalerror` or a core dump can write the environment to disk.
- **`localhost` is the system's to resolve.** A relay address given by `FRAPTO_RELAY_URL` as `localhost` goes through
  the system resolver; the file written by the relay always says `127.0.0.1`. Use `127.0.0.1` or `[::1]` where the
  resolver is not trusted.
- **Your own `permissions.toml` can widen things**, and the CLI will honour it: a rule such as `find *` allows
  `find . -delete`. Write allow rules narrowly.
- **Same-user attackers are out of scope.** Another process of your user can alter the files the CLI trusts (the trust
  list, the journal, `cli.toml`). The file tools re-check a path right before using it, and refuse a symbolic link at
  the last step, but an intermediate directory swapped at the last microsecond is not detected on every platform.
- **Stopping.** A timeout or Ctrl-C stops a command's whole process group and, on Linux, the descendants found through
  `/proc`. A program that starts a new session (`setsid`, a double fork, a daemon: `setsid sleep 1000 &` outlives the CLI and is not listed anywhere) escapes that. On macOS only the
  process group is stopped. Run as PID 1 of a container, the CLI leaves zombies behind. Windows has not been tried
  (UNVERIFIED).
- **Commands see a reduced environment.** Only a small allow-list of variables reaches a command (see
  `env_passthrough`). That keeps provider keys and tokens out of casual `env` output; it is not a security boundary,
  because `HOME` stays.
- **Files the model writes are plain files.** `write_file` and `edit_file` write what the model gives them; the undo
  journal keeps byte-exact copies of the old contents (including any secret in them) in the data directory.
- **What the CLI sends.** The text of your conversation, the file contents and command output the model reads go to the
  provider behind the route you chose, through your relay. The CLI redacts values it knows are secrets (the relay token,
  keys that match known formats) from what it prints and stores, but it cannot recognise every secret in a file you
  asked it to read. Do not let it read what you would not paste into the chat.

- **The app-server adds to this model** (details in [Security of the app-server](#security-of-the-app-server)): approval
  is never automatic and every doubt is a rejection; `trust.grant` is disabled by default; after SIGKILL of the server
  the commands it started may keep running; `app-server` in the `bun` binary is UNVERIFIED; the server's stderr is raw
  text; the child must be started with a clean `NODE_OPTIONS`.

No telemetry: the CLI makes no network request of its own except to the relay it is configured for. It does not check
for updates, report errors or count usage. The only record besides the sessions is the local audit log
(`audit.log` in the data directory: one line per permission decision, fixed text, never a command or a path).

### Standalone mode

Not supported in this version. The CLI does not start a relay by itself and does not talk to a provider directly. With
no relay it exits with code 3 and prints the command to start one (`frapto-relay serve`). Standalone mode is a Phase 3b
item.

## TUI

`frapto` with no prompt opens the interactive mode: a conversation in your terminal, with the agent's tool calls
listed as a ledger and a gate that stops before anything that changes your files or runs a command.

The design plan (palette, glyph vocabulary, layout, what degrades how) is in
[cli-tui-design.md](cli-tui-design.md). In short: the identity is a proof sheet. Frapto's own marks sit in the left
margin; the model's text is plain body text indented by two columns, so it can never be mistaken for a mark; the
approval gate is the single bold element on the screen.

### Requirements

Both standard input and standard output must be terminals. Otherwise the command prints one line and exits with
code 2, without touching the terminal:

```
frapto: Interactive mode needs a terminal (standard input and output must both be one). Use "frapto -p <prompt>" for a single, non-interactive request.
```

(The Japanese text is shown when the language is `ja`.)

### Keys

| Key                  | When                    | Effect                                                              |
| -------------------- | ----------------------- | ------------------------------------------------------------------- |
| Enter                | prompt                  | send (while a turn runs, the message is queued, at most 20)          |
| `\` then Enter       | prompt                  | new line                                                            |
| Left/Right/Home/End  | prompt                  | move by character (a grapheme cluster, so combining marks and emoji stay whole) |
| Up/Down              | prompt                  | move between lines of a multi-line message                          |
| Backspace/Delete     | prompt                  | delete                                                              |
| Ctrl-C               | turn running            | first press stops the turn, second press quits (exit 130)           |
| Ctrl-C               | idle                    | clears the text; press again on an empty prompt to quit (exit 130)  |
| Ctrl-D               | empty prompt, idle      | quit                                                                |
| `y`                  | approval gate           | allow this one action                                               |
| `a`                  | approval gate           | allow this kind of action for the rest of the session (only offered when the engine says it can be remembered and the whole action is shown; not accepted in the first second) |
| `v`                  | approval gate, `/trust` | read the whole text in a pager (Up/Down, PgUp/PgDn, Home/End; Esc leaves the pager) when it did not fit |
| `n`, `r`, Esc, Enter | approval gate           | decline. There is no default-allow: Enter declines                  |
| Ctrl-C               | approval gate           | decline and stop the turn                                           |

At the gate a key counts only when it arrives alone and after a quiet moment: the gate ignores every key until half a
second has passed since you last touched the keyboard (a key it ignores restarts the wait, so typing that was already
under way cannot answer it), and what you had typed ahead is thrown away when the question appears. A pasted `y`,
bracketed paste and any multi-character input never answer it.

Paste is handled by the program, not trusted to the terminal: everything between the start marker and the FIRST end
marker is text and nothing else (control characters in it are removed), a stray or repeated end marker is dropped
together with the text that follows it in the same chunk, and for 200 ms after any paste every key but Ctrl-C is
ignored. Pasted text goes into the prompt only; a pasted newline never sends it, and a pasted `y` never answers a
question.

A long command or diff in the approval question is cut to the screen (the title, the tool and the keys always stay in
view) with a "N lines hidden" marker. `v` opens the whole text. A cut question is marked incomplete, so `a` (always)
is not offered for it; `y` and `n` still work.

### Slash commands

| Command                        | Aliases   | Effect                                                                 |
| ------------------------------ | --------- | ---------------------------------------------------------------------- |
| `/help`                        | `/?`      | list the commands                                                      |
| `/new`                         | `/clear`  | start a new session                                                    |
| `/resume`                      |           | pick an earlier session of this project                                |
| `/undo`                        |           | undo the last turn's file changes (shows a report; asks before restoring files outside the workspace) |
| `/compact [focus]`             |           | summarise the earlier conversation to free room; the optional focus says what to keep (see "Context compaction") |
| `/approval [mode]`             | `/mode`   | show or set the approval mode (`suggest`, `auto-edit`, `full-auto`); `full-auto` needs `/approval full-auto confirm` |
| `/route [name]`                |           | show or switch the model route                                         |
| `/trust`                       |           | review what this project asks you to trust (its permission rules, its instructions) and decide |
| `/status`                      |           | session, route, approval mode, context size against the window, compactions, undo state, the shell sandbox and one line for the MCP servers |
| `/mcp`                         |           | each MCP server: state (starting, ready, idle, reconnecting, failed, disabled), tools, tools not added or blocked, its sandbox state and working directory; never its command line. A server that is not sandboxed says so |
| `/sandbox`                     |           | whether shell commands run in a sandbox and why (not), without claiming more than the start-up self-test found |
| `/exit`                        | `/quit`   | quit                                                                   |

Commands that change the session are refused while a turn is running (`/mcp` and `/sandbox` only show).

The approval of an MCP tool (its name starts with `mcp__`) is marked `external tool (untrusted)` and has no always-allow key: it is asked every time.

### Appearance and accessibility

State is always a glyph plus a word (`● running`, `◐ waiting`, `✓ done`, `× failed`, `○ declined`); colour is only
added to it.

| Setting                      | Effect                                                                    |
| ---------------------------- | ------------------------------------------------------------------------- |
| `NO_COLOR` (any value), `TERM=dumb` | no colour; bold and reverse video only                             |
| 16-colour terminals          | the 16-colour palette of the design plan                                  |
| `FRAPTO_ASCII=1`             | ASCII glyphs and rails (the default when the locale is not UTF-8 or `TERM=dumb`) |
| `FRAPTO_UNICODE=1`           | force the Unicode glyphs                                                  |
| `FRAPTO_PLAIN=1`, `INK_SCREEN_READER=true` | linear text without bars or boxes; the approval is announced as a sentence |
| `FRAPTO_REDUCE_MOTION=1`     | no animation; the spinner is also off when output is not a terminal       |

Widths use terminal cell widths, so Japanese (full-width) text, emoji and combining marks wrap and align correctly,
down to 40 columns (below 56 columns the gate's keys stack vertically).

### What the screen never does

- Text from the model, from tool output and from file names is passed through the display sanitiser before it reaches
  the screen: escape sequences, bidi controls and other control characters are replaced, not interpreted.
- The approval prompt is built from the engine's description of the action (tool, files, diff, command), never from
  model text.
- The terminal is restored (cursor, raw mode, bracketed paste) on every way out: quit, signal (SIGINT 130, SIGTERM 143,
  SIGHUP 129), a closed terminal and an unexpected error.
- Running shell commands are stopped with their whole process group on exit.

### Trust

A project can carry its own allow rules (`.frapto/permissions.toml`) and instructions (`FRAPTO.md`, `AGENTS.md`).
Neither is used until you trust exactly that content. The interactive mode never asks by itself in the middle of what
you are typing: it says at the start that something is not trusted yet, and `/trust` shows it. The question lists the
rules, or the files with their sizes and an escaped preview, and the digest the decision is recorded against. It
defaults to no: only `y`, after the quiet moment, trusts it (Enter, Esc and `n` do not), there is no "always", a paste
cannot answer it, and when the text does not fit the screen `y` is only accepted after you have scrolled to the end
(`v`). On yes the decision is recorded and the session is opened again, the same session with its conversation, with the
project settings in effect. If the file changes, trust ends and `/trust` offers the new content.

`-p` cannot ask: it ignores project allow rules and instructions that are not already trusted and says so on stderr.
Trust given in the interactive mode is what `-p` then relies on. There is no `frapto trust` command and no
`--trust-project` flag in this version.

## Scripting (`-p`)

`frapto -p "question"` prints the answer and nothing else on standard output; warnings, errors and `--verbose` lines go
to standard error. `--output-format json` prints one JSON document instead (`version`, `session_id`, `result`,
`stop_reason`, `turns`, `tool_calls`, `denied_count`, `usage`, `relay`, `errors`, and, added later without changing
anything else, `stop_detail`, `compactions`, `elisions` and `summarizer_usage`).

- **Why a run stopped.** `stop_reason` is `complete`, `length` (the model reached its output limit; exit code 4),
  `content_filter` (the provider withheld the answer; exit code 1), `incomplete` (a finished turn that carries a
  note this version does not know; exit code 1), `max_tool_calls`, `budget`, `aborted` or `error`. `detail` is a
  sentence for people (English, it may change: do not parse it). `stop_detail`, present whenever there is a `detail`,
  is the machine-readable cause: `output_limit`, `content_filter`, `tool_call_limit`, `token_budget`, `wall_clock`,
  `log_broken`, `checkpoint_failed` or `context_full`. Exit codes and `stop_reason` follow `stop_detail`, never the
  wording of `detail`. `stop_detail` was added to version 1 of the document (additions only; `version` stays 1).
- **Errors in the JSON.** Each entry of `errors` has `type` and `message`. When the request may have reached the relay
  and what it did is not known (the answer stream was cut off, went idle, or never started, a connection was lost after
  the request was sent, or the relay side answered 504), the entry also has `"outcome_unknown": true`. Do not assume
  that nothing happened: look at the project before you run the same task again. The text on standard error says
  "(outcome unknown)" in the same cases. The field is only present when true.
- **A closed standard output.** If the reader of the pipe goes away early (`frapto -p ... | head`), the CLI stops
  writing, prints nothing about it and exits with the code of the task (0 when it finished), not with 141.
- **A rotated relay token.** The CLI reads the relay's token from `relay.json` and reads it again once if the relay
  answers 401 (the relay was restarted with a new token). A token given in `FRAPTO_RELAY_TOKEN` is fixed for the life of
  the process: after the relay rotates it the request fails with exit code 1 and a line that says so; start `frapto`
  again with the new token.

### Exit codes

| Code | Meaning                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------- |
| 0    | done (a tool call that was refused is not a failure: the model was told and went on)                                  |
| 1    | the run failed: model or relay error, session or undo-journal trouble, an unexpected error; also the answer was withheld by the provider's content filter |
| 2    | the command line, `cli.toml`, `permissions.toml` or a directory setting is not valid; nothing was run                |
| 3    | no usable relay (start it with `frapto-relay serve`), or the relay went away during the run                          |
| 4    | stopped by a limit: tool calls, tokens, the turn's time, the model's output limit (`stop_reason` `length`), or a conversation that no longer fits the context window (`stop_detail` `context_full`) |
| 5    | `app-server` only: the protocol broke down (too many consecutive protocol errors, handlers that never return, a write queue that overflowed, a notification that is not valid) |
| 130  | interrupted (Ctrl-C); 143 for SIGTERM, 129 for SIGHUP (`-p`; `app-server` exits 0 on a stop)                                                             |

### Scripting notes

- In `-p` mode an action that needs approval is **denied**, and the model is told that the action was not run because
  it needs the user's approval and the session is non-interactive, so nobody was asked (and that nothing is wrong with
  the tool): not "the user rejected it", which would be false. This holds for MCP tools in every approval mode, `full-auto`
  included: they always ask, so under `-p` they are never run. A `-p` run still starts the configured MCP servers and waits
  for them before its first request (their warnings are on standard error), so the model sees their tools and is refused
  honestly when it calls one. Its count is `denied_count` in the JSON (it counts every call the agent loop did not run: a refusal by the permission
  rules, a rejected approval, a call with invalid arguments or an unknown tool name). A script that needs the agent to run commands must pass `--approval
  auto-edit` or `--approval full-auto` and accept what the [security model](#security-model-and-limits) says.
- `-p` never takes `full-auto` from `cli.toml`; only the flag turns it on.
- The prompt comes from the argument or, with no argument, from standard input (read to its end: a standard input that
  never closes makes the CLI wait; at most 1 MiB). An argument that is not valid UTF-8 is read with U+FFFD in its place.
- The answer stream gives up after 300 s without a first byte, 90 s of silence, or 20 minutes in all (not
  configurable; the 20 minutes count even while bytes keep arriving, and a call that ran that long is not sent
  again); a request is retried once if it fails before the first byte.
- Use `--no-session` for a run that must leave nothing behind, and `--cwd` to choose the project without `cd`.

## App-server process

`frapto app-server` serves the app-server protocol (newline-delimited JSON-RPC) on standard input and output, for an
editor or another program that starts frapto as a child. It takes only `--max-sessions <1-8>` (default 8),
`--approval-timeout <10-3600>` seconds (default 600), `--parent-pid <pid>` and `--debug`; it is a usage error (exit 2)
to combine it with `-p`, `--resume`, `--cwd`, a prompt or any other option.

### Starting it

- **Standard output holds frames and nothing else.** From the first instruction of the program, `console.*`, any other
  write to standard output and Node warnings are redirected to standard error (redacted, one line each). A crash prints
  one redacted line on standard error and exits 1; it never writes to standard output. Ink and React are not loaded.
- **Ending.** End of input (the client closed the pipe) and SIGINT, SIGTERM and SIGHUP all do the same: every running
  turn is aborted, every session is closed (its log and journal released), the shell commands that sessions started are
  killed (frapto kills its own process groups only), and the process exits 0 within 5 s, **also when the client no longer
  reads standard output** (after 3 s of waiting for it, what is still queued is dropped and the process leaves). A
  complete last line without a newline at the end of the input is still handled. The same signal a second time exits at
  once (128 plus the signal number); a different one (SIGTERM, then SIGHUP from a process manager) is the same request and
  changes nothing. The handlers are installed after the program has loaded (about 100 ms after the start): a signal
  before that kills the process by the signal, and one that arrives after the process has finished its stop does too. The `shutdown` request replies first and then exits 0; later requests get error -32013.
- **Exit codes of a stop.** A stop by signal, EOF or `shutdown` exits **0** for `app-server` (the exit table of the
  [scripting](#exit-codes) section, with 130/143/129 for a signal, is for `-p`); a client cannot tell a graceful stop from
  a hard one by the code alone. A failure of standard input exits 1 with one line on standard error.
- **SIGKILL of frapto itself** is not handled by anything: the shell commands it started keep running (they belong to
  their own process groups) until they end by themselves, and the lock files of its sessions stay behind (recognised as
  stale at the next start). The guarantee above is for EOF, `shutdown`, signals and `--parent-pid`; there is **no
  working mitigation yet**: the shell tool starts each command detached, in its own session and group ("own session"), so a group kill of
  the server's group does not reach it (the library has no pid export, no kill escalation and no marker to sweep by).
- **A truncated last frame.** When the server leaves with output still queued (a client that stopped reading, exit 5 on a
  write overflow, a crash), the stream can end in the middle of a line. A reader must treat an unterminated last line as
  lost (the protocol's line splitter reports it as truncated).
- **A crash** (an uncaught exception) prints one redacted line on standard error, kills the shell groups and exits 1; the
  sessions are not closed in an orderly way (no `session.closed`; their logs are resumable, the lock files are stale).
- **Environment.** Start the server with a clean `NODE_OPTIONS` (no `--require` or `--import` preloads): code that runs
  before frapto can write to standard output and cannot be stopped from there.
- **`--parent-pid`.** The server checks every 2 s that this process still exists and stops like end of input when it
  does not, so a client that was killed leaves no server behind.
- **Exit 5** means the connection was ended because of the protocol: more than 50 consecutive protocol errors, handlers
  that never returned, or an outbox that overflowed (the turns are aborted first). A closed pipe on standard output
  (EPIPE) ends the server with exit 0; any other error of standard output exits 1.
- **Back-pressure.** Standard input is paused while 32 requests are in flight, and the sessions' output is held back while
  more than 64 KiB wait for a slow reader.
- `FRAPTO_DEBUG=1` logs method names and sizes of requests on standard error, never their parameters.
- Every answer to an approval is recorded in the audit log (`audit.log` in the data directory) with fixed words only.

### Writing a client

The contract is [`spec/app-server.protocol.md`](../spec/app-server.protocol.md) (methods, notifications, errors, limits,
examples, all checked against the code by tests); its machine-readable form is `spec/app-server.schema.json`, generated by
`pnpm gen:appserver` (`pnpm gen:appserver:check` fails when it is stale). The protocol is a **draft** until Frapto Desktop
(Phase 4b) implements it. For TypeScript there is `@frapto/app-server-client` (it validates what the server sends before it
hands it on). What a client developer must know:

- A client implements a `Transport` (write a line, read lines, close) for its pipe; `@frapto/app-server-client/node`
  starts `frapto app-server` as a child process (no shell, argument vector only) and a WebView or Tauri shell supplies its own.
- **An approval handler is required.** Without one every approval request is rejected. The server never approves on its
  own; see below.
- **`session.send` answers first**: its response means "the turn started" and every notification of that turn is written
  after it. Wait for `turn.completed`, not for the response. A second `send` on a busy session is refused, not queued.
- **Warnings are text in the language of the CLI** (`session.start`, set by the person's `language`), not structured and
  not translated by the client; a GUI that must act on trust reads the structured `trust` member instead.
- The client library has **per-method timeouts**: 30 s by default, 60 s for `session.undo`; `session.compact` waits up to 180 s
  (a compaction may wait for the summariser, up to 120 s by default). The server cuts a handler after 150 s.
- Start the child with a clean `NODE_OPTIONS`; keep the server's stderr for diagnostics (it is redacted, one line each,
  but is raw peer text and must be shown as text).

### Security of the app-server

- **Approval is never automatic.** A tool call that needs a person's decision becomes an `approval.request`; no answer, a
  late answer (after `--approval-timeout`, default 600 s), a duplicate, a forged id, an answer from another session, an
  interrupt, a closed session, a disconnect and a shutdown are all a **rejection**, which the model is told and the
  audit log records. A client that wants "approve always" must offer it only when the request says `canRemember`.
- **No token and no path in the protocol.** `config.get` and `trust.get` are built from an allow list; the relay token is
  read by the server and never leaves the process. A GUI is as trusted as the person: a client that is allowed to
  approve can run commands with the person's rights (see the model above); `session.setApproval` to `full-auto` needs the
  same explicit confirmation as the TUI.
- **`trust.grant` is disabled by default** (-32601, `data.code` `disabled`). The person switches it on with
  `[app_server] allow_trust_grant = true` in their own `cli.toml`; a project file cannot. A grant needs only the hash of
  the file, which any local client can compute, so it is not a human factor; it affects new sessions only.
- **Orphans.** End of input, `shutdown`, SIGTERM, SIGHUP and `--parent-pid` stop every turn and kill the shell command
  groups. **SIGKILL of the server cannot be handled: commands it started may keep running** (Node has no parent-death
  signal; as with `setsid` in the model above) and lock files are left stale. Shell commands run in their own session, so a
  group kill does not reach them either (see "own session" above); accept the limit. Tests pin it (`SIGKILL of the server`).
- **`bun` single-file binary: `app-server` is UNVERIFIED there** (the binary itself is experimental). Use the Node bundle.
- **Not covered by any test:** Windows and macOS (pipes, signals, process trees), a real Tauri sidecar, real providers'
  compaction quality; see the follow-ups document of Phase 3b-1.

## Install and build

**Status: nothing is published.** `apps/cli/package.json` has `"private": true`, so `npm publish` refuses, and no
workflow publishes or holds a registry token. What exists is the build of the artifact and the checks on it. The
`publishConfig` (public access, provenance) is a placeholder for the day that is decided; the package name `frapto`
may not be available (see the open questions in the Phase 3a plan).

### The package (the main way)

The CLI is one file, `apps/cli/dist/frapto.mjs`: ESM with a `#!/usr/bin/env node` line and the executable bit, with
every dependency (Ink, React, the yoga layout engine as inlined wasm, the workspace packages) bundled in. `npm` links
it as the `frapto` command (`bin`). The package has no runtime dependencies, no install scripts, and needs Node.js
22.12 or newer (`engines`).

```
pnpm install --frozen-lockfile
pnpm build:cli                # apps/cli/dist/frapto.mjs
node apps/cli/dist/frapto.mjs --version
(cd apps/cli && npm pack --dry-run)   # what would be published: nothing is sent anywhere
```

`npm pack` contains exactly `dist/frapto.mjs`, `package.json`, `README.md`, `LICENSE` (Apache-2.0), `NOTICE` and
`THIRD_PARTY_LICENSES.txt`. No source, no source map, no tests.

What was run, on Linux x64 only: Node.js v22.23.5 and v24.22.3 (`--version`, `-p` against the fake relay, the real
relay in the end-to-end suite on Node 22). Node 20 is below `engines` and was not tried. `frapto --version` takes about
115 ms on Node 22 (median of ten runs; the unit test allows 300 ms). **macOS and Windows are UNVERIFIED**: the unit
tests run on them in CI, and on Windows without failing the workflow, but the bundle was never run there while this was
written, and the end-to-end suite (real relay, pseudo terminal) is Linux only.

### What the build guarantees, and how it is checked

`pnpm check:cli-bundle` (and, on the unbuilt tree, `apps/cli/src/bundle.test.ts`, which builds the bundle itself):

- the build is reproducible: the same bytes on a second build, from another checkout path, and with any `NODE_ENV` in
  the caller's shell (`development`, `test`, `production`, empty). The build pins the production JSX runtime and
  `process.env.NODE_ENV` itself;
- no import of anything but Node built-ins, no `node_modules` needed: the bundle is copied into an empty directory and
  run there with an empty environment (`--version`, `--help`);
- no development code: the `DEV` switch of Ink (React DevTools, a read of its own `package.json`) is removed at build
  time and the build fails if Ink changes shape; nothing of `testing.ts` or the test kit is in the file;
- no source map, no absolute path of the build machine (`/home/...`, `/Users/...`, `/root`, `/tmp/...`, `/var/folders`,
  `/opt`, `/builds`, CI workspaces, `C:\Users\...`, the checkout, the home directory, the account's name), no
  token-shaped string and no value of a build-environment variable whose name says secret (`TOKEN`, `SECRET`,
  `PASSWORD`, `PASSWD`, `PAT`, `PASS`, `AUTH`, `KEY`, `API_KEY`, `CREDENTIAL`, `PRIVATE_KEY`);
- no code built from strings except the one documented place: the search tool runs a user's regular expression in a
  worker thread whose source is a string (`eval: true`) so that a catastrophic expression can be abandoned. The scan
  covers `eval` (also `(0, eval)` and `globalThis[...]` / `Reflect.get(globalThis, ...)` lookups), `new Function`,
  `.constructor(...)` calls and the `AsyncFunction` family, `vm`, `data:` imports, `import()` / `require()` with
  anything but a string literal, `createRequire` (allowed once, in the bundler's own runtime), `process.binding` /
  `dlopen` and `getBuiltinModule`. The scan is textual and over-inclusive on purpose: a hit is a review item;
- no process can be started except by the shell tool (`packages/agent-core/src/shell/exec.ts`: `execFile`, `spawn`).
  The bundle's `child_process` imports and every use of what they bind are attributed to their module and checked
  against that list (`CHILD_PROCESS_ALLOWED` in `scripts/check-cli-bundle.mjs`). This replaced a real gap:
  `terminal-size` (an Ink dependency) ran `tput` / `resize` with `execFileSync` and the whole environment, the relay
  token among it. The build now aliases it to `apps/cli/src/shims/terminal-size.ts`, which reads `process.stdout` only
  (Ink falls back to 80x24 without a size). The scan cannot see a process started by code it cannot read (a native
  addon, a WebAssembly module): the bundle contains none, and `process.binding` / `dlopen` are findings;
- no `http(s)` / `ws(s)` URL with a literal host except three documented ones (an example address in an error message,
  links in Ink's and React's messages); the CLI connects only to the relay the user configures;
- a size budget of 1.7 MB (the bundle is 1.49 MB, unminified on purpose so that it can be read and audited);
- the package files above and nothing else.

### Licences

Frapto is Apache-2.0. The bundle contains 37 third-party packages (all MIT, except ISC for `signal-exit` and
BSD-3-Clause for `smol-toml`). `pnpm licenses:cli` writes, from the bundle itself and `pnpm-lock.yaml` (not from the
manifest, which also lists dev-only packages): `apps/cli/THIRD_PARTY_LICENSES.txt` (name, version, licence, lockfile
integrity, licence text and NOTICE texts of every bundled package), `apps/cli/NOTICE`, and a generated block in the
repository `NOTICE`. It fails for a licence outside the allow-list (exactly MIT, ISC, Apache-2.0, BSD-2-Clause,
BSD-3-Clause, BlueOak-1.0.0, 0BSD; a test pins the set, so adding one is a decision made in that test too), for an
unknown or missing licence and for a package with no licence text. `A OR B` takes the allowed side that comes first
in that list (MIT before ISC before Apache-2.0 ...), whatever the order in the expression, so the same package is
always used under the same licence; an `AND` side ranks as its last member and needs every member allowed; `WITH`
fails. The text is checked as well: a licence file that is a placeholder (`TODO`), too short, names a licence this
project does not accept (GPL, LGPL, AGPL, MPL, SSPL, EPL, ...) or does not carry the wording of the declared licence
(a fingerprint per licence: MIT under an ISC label fails, a GPL text under an MIT label fails) stops the run.
`yoga-layout@3.2.1` ships no licence file; its text is the `LICENSE` of the upstream tag `v3.2.1`, byte for byte (it
names "Facebook, Inc. and its affiliates"; the package's source headers say "Meta Platforms, Inc. and affiliates"), kept
as an explicit, version-pinned override in the script, which refuses another version. `pnpm check:cli-notice` fail when the committed files are stale or `NOTICE` lacks a bundled package; both run in CI.
No SBOM is produced: nothing asks for one yet.

### Signing and provenance

**Code signing is staged, not done.** The tarball and the binary are unsigned. Provenance (`npm publish --provenance`
from a CI run) is configured as a placeholder only. macOS notarization and Windows signing, if the binary is ever
distributed, are not set up.

### The optional single-file binary (experimental)

`pnpm build:cli:binary` runs `bun build --compile --minify` on the bundle for the machine it runs on. Without `bun` it
prints `skipped: bun not found` and succeeds. `bun` is not a dependency of this repository and the build never
downloads it. The script turns off Bun's autoloading of `.env` and `bunfig.toml` from the working directory (otherwise a
repository could configure the CLI, or run a preload, just by being the current directory).

Tried with bun 1.4.4 on Linux x64 (a file of about 105 MB): `--version`, `-p` through the real relay, `grep` through
the worker started from a source string, the interactive mode on a pseudo terminal (raw mode in and out), and
Ctrl-C ending a running command together with its child processes all work, and `.env` / `bunfig.toml` are not
loaded. One difference: Bun's regular-expression engine does not backtrack catastrophically on `^(a+)+$` the way V8
does, so the "took too long" path of the search tool is exercised only on Node. **Not tried: any other platform or
architecture (macOS, Windows, arm64), other Bun versions.** The binary also contains the Bun runtime and the components
it links (JavaScriptCore is LGPL-2.1), whose licence notices are not part of `THIRD_PARTY_LICENSES.txt`. For that
reason the binary is **not** a release artifact: it must not be redistributed until Bun's own notices are added to what
ships with it. The script writes `frapto-bin.licenses.txt` next to it with the Frapto and package texts and a
statement of this gap.

## Evaluation harness

`apps/cli/eval` holds ten small coding tasks (fix a failing test, rename a function, add a function with tests, count
calls, create a config file, extract a helper, answer from the code, report test failures, add a CLI flag, remove an
unused function). It is a development tool: it is not part of the published package, and it is for people working on
Frapto, not for users of the CLI.

```
pnpm --filter frapto eval --scripted        # no model, no network: scripted replies through a real relay
pnpm --filter frapto eval --route frapto/auto   # a real route of your relay (manual)
pnpm --filter frapto eval --list            # list the tasks; --only <id|NN> (repeatable) picks some; --json prints JSON
```

- **`--scripted`** starts a real `frapto-relay` (built with `go build`, so a Go toolchain is needed) with a fake
  upstream that plays a fixed script of tool calls for each task, runs the real `frapto -p --approval full-auto`
  bundle in a fresh temporary project, and grades the result with the checks in the task's `task.json` (file contents
  and a check command such as the project's own tests). It measures the harness and the CLI end to end; it says
  **nothing about how well a model does**. The tests in `eval/eval.test.ts` (part of `pnpm e2e:cli`) prove that the
  checks are not vacuous: a project left unchanged, a wrong solution and a tampered one all fail.
- **`--route <name>`** runs the same tasks against a real model on a route of your relay and reports a pass or fail per
  task. It is **UNVERIFIED with real providers**: it has been run only against the fake upstream. It spends real
  tokens, takes minutes, and is not deterministic, so a failed task is a data point, not necessarily a bug. It runs
  with `--approval full-auto`, so **the model runs commands with your privileges and there is no sandbox** (see
  above); the tasks run in a throw-away project with a throw-away `HOME`, but that is a convenience, not isolation.
  It prints this warning on standard error. It refuses cleanly (exit 3) when no relay is found or the route does not
  exist (it lists the routes the relay has).
- The harness runs on Linux and macOS only (the checks run `/bin/sh`).
- Exit codes: 0 all tasks passed, 1 a task failed, 2 usage or a task file is not valid (also a check that is vacuous),
  3 tooling missing (no Go toolchain, no relay, unknown route), 4 the harness itself failed.
- Reports and output never contain the relay token; the token goes only into the child's environment.

There is no target success rate yet: it is set after a first baseline on a real route (an open decision, see the
follow-ups document).
