# Frapto CLI

This page documents the interactive mode (the TUI) of the `frapto` command. Other sections (one-shot `-p` mode,
configuration, exit codes) are described in `apps/cli/src/exit.ts` and `frapto --help`.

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
| `/approval [mode]`             | `/mode`   | show or set the approval mode (`suggest`, `auto-edit`, `full-auto`); `full-auto` needs `/approval full-auto confirm` |
| `/route <name>`                |           | switch the model route                                                 |
| `/trust`                       |           | review what this project asks you to trust (its permission rules, its instructions) and decide |
| `/status`                      |           | session, route, approval mode, token estimate, undo state              |
| `/exit`                        | `/quit`   | quit                                                                   |

Commands that change the session are refused while a turn is running.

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
`stop_reason`, `turns`, `tool_calls`, `denied_count`, `usage`, `relay`, `errors`).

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
