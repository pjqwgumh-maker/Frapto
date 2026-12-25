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
| `a`                  | approval gate           | allow this kind of action for the rest of the session (only offered when the engine says it can be remembered) |
| `n`, `r`, Esc, Enter | approval gate           | decline. There is no default-allow: Enter declines                  |
| Ctrl-C               | approval gate           | decline and stop the turn                                           |

At the gate, a key counts only when it arrives alone. A pasted `y` followed by a newline, bracketed paste and any
multi-character input are ignored, and keys typed within the first 350 ms after the gate appears are ignored too,
so type-ahead from the previous message cannot answer a question you have not seen.

### Slash commands

| Command                        | Aliases   | Effect                                                                 |
| ------------------------------ | --------- | ---------------------------------------------------------------------- |
| `/help`                        | `/?`      | list the commands                                                      |
| `/new`                         | `/clear`  | start a new session                                                    |
| `/resume`                      |           | pick an earlier session of this project                                |
| `/undo`                        |           | undo the last turn's file changes (shows a report; asks before restoring files outside the workspace) |
| `/approval [mode]`             | `/mode`   | show or set the approval mode (`suggest`, `auto-edit`, `full-auto`); `full-auto` needs `/approval full-auto confirm` |
| `/route <name>`                |           | switch the model route                                                 |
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

### Not in this version

- The trust questions for a project's own permission rules and instructions are not asked in the interactive mode yet:
  as in `-p` mode, nothing from a project is trusted unless it was recorded as trusted before.
