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
