# Frapto CLI: the terminal UI (design plan)

Status: implemented in `apps/cli/src/tui` (Phase 3a, Task 15). This is the design plan that was written
before the code, reviewed against the generic defaults, revised, and then built. Screens in this file are
ASCII sketches of what `docs/cli.md` calls the interactive mode.

## 1. Who and what

One person, in a terminal, handing small coding jobs to an agent that can read files, edit them and run commands in
their project. The primary job of the screen is not to look busy. It is to make three things unmistakable:
what the agent said, what the agent did (and whether it worked), and the one moment where the agent asks permission.

## 2. Identity: the proof sheet

A terminal has no background we may choose and no fonts we may pick, so identity is made from three things only:
colour used as ink on the user's own background, a small fixed glyph vocabulary, and the rhythm of a left gutter.

Frapto's screen is a **proof sheet**. The page body is plain terminal text. Everything that is Frapto's own voice is
a *mark in the margin*, in the four pencils of a proofreader:

| pencil        | token      | truecolor | ANSI-16        | means                                   |
| ------------- | ---------- | --------- | -------------- | --------------------------------------- |
| blue pencil   | `proof`    | `#5B8CFF` | `blueBright`   | the agent is working; the user's rail   |
| highlighter   | `gate`     | `#FFB02E` | `yellowBright` | needs a person (waiting, approval)      |
| green tick    | `kept`     | `#3DBE8B` | `green`        | done, kept, added line                  |
| red pencil    | `struck`   | `#F0544F` | `red`          | failed, removed line                    |
| (graphite)    | `quiet`    | `#8B93A1` | dim + `gray`   | everything secondary                    |

Body text is never coloured (it is the terminal's default foreground, so it reads on light and dark terminals).
Colour appears only on glyphs, labels and the gate. A *declined* action uses `quiet`: declining is the person's own
choice, not an alarm.

**The ledger.** Tool calls are entries in a ledger: a status glyph, the status word, the tool, what it touched, with
the status words aligned in a column. Status is never colour alone: glyph + word, always.

```
  ● running   run_command  npm test
  ✓ done      read_file    src/net/fetchJson.ts
  × failed    edit_file    src/net/fetchJson.ts
  ○ declined  write_file   notes.md
  ◐ waiting   run_command  rm -rf build
```

**The gate (the one bold place).** Approval is the only screen element that is loud: a full-height heavy bar `▌`
in `gate`, a title band in inverse video, and nothing else on the screen ever uses either. Column 0 belongs to the
engine: model text is always indented at least two columns and always passes through the display sanitiser, so it
cannot draw a bar at column 0, cannot colour itself and cannot move the cursor. The gate is also always the last
thing on screen, directly above the input, and takes over the keyboard.

## 3. Type (terminal equivalent)

* One face: the user's monospace. Weight is the only contrast: **bold** for the tool name, the user's own words and
  the gate title; dim for meta (paths in a result, token counts, hints); inverse for exactly one thing, the gate band.
  No italics (poor support), no underline, no blinking.
* Sentence case everywhere. No all-caps eyebrow labels, no tracked-out headings, no `→` on everything.
* Rhythm: a 2-column gutter (glyph, space). One blank line between turns, none inside a turn. Width of text is
  capped at 100 columns on wide terminals and left-aligned (never stretched, never centred).
* Glyph vocabulary (Unicode / ASCII): running `●` `*`, waiting `◐` `?`, done `✓` `+`, failed `×` `x`,
  declined `○` `o`, user rail `▎` `|`, gate bar `▌` `#`, caret for the input `›` `>`.

## 4. Layout

Main screen (not the alternate screen): finished lines go to the terminal's scrollback and stay copyable. Only a small
live region at the bottom is redrawn: the streaming answer, running tool entries, the gate, the input, one status line.

Welcome / idle:

```
frapto 0.1.0  suggest  frapto/auto
project /home/me/app  session s_3f9a…

Ask for a change, or type /help.

› _
  suggest  frapto/auto  0 tokens                         Ctrl-D quits
```

Streaming answer with a tool entry:

```
▎ add a retry to fetchJson

  I'll read the helper first, then change it.

  ✓ done      read_file    src/net/fetchJson.ts
  ● running   run_command  npm test
  Retrying is not there yet; the test fails as expected.▌   (live tail)

› _
  suggest  frapto/auto  1.8k tokens                      Ctrl-C stops
```

Approval prompt (wide):

```
▌ Approval needed  run_command
▌
▌    git push origin main
▌
▌  Why you are asked: shell commands need approval in suggest mode.
▌  y  allow once      a  always allow      n, Enter, Esc  deny
```

Approval with a diff (edit_file) and warnings:

```
▌ Approval needed  edit_file  src/net/fetchJson.ts
▌
▌  @@ -12,3 +12,9 @@
▌   export async function fetchJson(url) {
▌  -  return (await fetch(url)).json();
▌  +  for (let i = 0; i < 3; i++) { ... }
▌  … 41 more diff lines are not shown.
▌
▌  ! 2 hidden characters in this action are shown escaped.
▌  ! The preview is incomplete, so you are asked every time.
▌  Why you are asked: edits need approval in suggest mode.
▌  y  allow once      n, Enter, Esc  deny
```

Narrow (40 columns): the ledger drops its column alignment and the gate keys stack.

```
✓ done  read_file
  src/net/fetchJson.ts
▌ Approval needed
▌ run_command
▌   git push origin main
▌ Why: shell commands need
▌ approval in suggest mode.
▌ y  allow once
▌ n  deny (also Enter, Esc)
```

Error and limit states are notices in the gutter, with a way out:

```
× The relay stopped answering (relay_network). Start it with: frapto-relay serve
  Your message is kept; press Enter to send it again.
```

`/undo` report:

```
  Undid turn 3.
  restored: src/net/fetchJson.ts
  removed: src/net/retry.ts
  A shell command ran in this turn. What it did is NOT undone.
```

Session picker (`/resume`): arrow keys move, Enter picks, Esc cancels; one line per session, newest first, with
age and the first words of the first prompt.

```
Resume a session
  › 2026-12-25 09:14  add a retry to fetchJson
    2026-12-24 17:02  rename the config loader
  Up/Down choose  Enter resume  Esc cancel
```

## 5. Degradation (a floor, not a feature)

| situation                       | behaviour                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `NO_COLOR` / `TERM=dumb`        | no colour; the gate keeps its bar and its text title (no inverse needed); glyph + word still there |
| 16 colours                      | the ANSI-16 column above                                                                          |
| non-UTF-8 locale / `TERM=dumb`  | ASCII glyph set (section 3), no box or block characters                                           |
| not a TTY on stdin or stdout    | interactive mode refuses: exit 2 and "use `frapto -p`"                                            |
| reduced motion / not a TTY      | no spinner: the running lamp is a static `●`; the live tail is redrawn at most ~20 times a second  |
| screen reader (`INK_SCREEN_READER=true`, `FRAPTO_PLAIN=1`) | linear text, no bars: "Approval needed. run_command wants to run: ... Press y to allow once, n to deny." |
| Japanese UI                     | every string from `messages/ja.ts`; layout uses cell widths (full-width characters count 2)       |
| 40 columns                      | no alignment columns, stacked keys, text wraps by cell width                                      |
| slow terminal / huge output     | deltas are coalesced; the live region holds at most `rows - 6` rows (min 4), older text goes to scrollback once |

## 6. Review of this plan against the generic defaults

* Palette: not cream + terracotta, not near-black + acid green. There is no background at all (we cannot choose one).
  The four pencils are a status vocabulary with a reason (proofreading), and body text stays uncoloured. Blue, amber,
  green and red are close to a traffic light, which is the honest cost of colour that must work on any terminal
  theme; the identity is therefore carried by the *ledger alignment*, the margin gutter and the gate, not by hue.
* No tracked-caps eyebrow labels; the one label-like element (the gate title) is sentence case and is the only inverse
  element. No boxed identical cards: there are no boxes at all (box-drawing is also noise for a screen reader). No `→`.
  No middle-dot meta strings: fields are separated by two spaces.
* Revision made during review: the first draft drew the approval prompt as a bordered box with an amber title. A box
  would be the SaaS-card default and costs two columns per row on a 40-column terminal, so it became the heavy bar
  plus an inverse band. The first draft also coloured the whole tool line; colour is now confined to glyph and word.
* Boldness is spent once, on the gate; everything else is plain text, dim text and four small glyphs.

## 7. Safety properties the design relies on

* Anything a model, a tool or a file can influence reaches the screen only through the display sanitiser
  (escape sequences, OSC, bidi and control characters never arrive); action texts for the gate are already escaped by
  the engine and are shown as they are, never escaped twice.
* The gate text comes from the engine (tool name, summary, command, diff, reason). No model prose is in it.
* Only a single, deliberate key press answers the gate: `y`, `n`, `a`, `r` (reject), Enter (deny), Esc (deny), Ctrl-C
  (deny and stop the turn). A paste (bracketed or not) or two keys in one burst are ignored. There is no default that
  allows. What counts as "deliberate":
  * **Quiet period.** A decision key is accepted only when at least 500 ms have passed since the LAST key of any kind
    (and since the gate opened). A key that is ignored restarts the wait, so type-ahead (a person typing at 120 ms a
    key) can never reach it. Whatever was typed ahead is flushed when a gate opens. `a` also needs one full second
    since the gate opened. A second key within 12 ms of an accepted `y` cancels it.
  * **Paste is owned by the program** (`paste-guard.ts`, `guarded-stdin.ts`, between the terminal and Ink). The text
    between the start marker and the FIRST end marker is inert (escapes and controls removed, 1 MiB cap) and goes to
    the prompt only. A stray end marker, or a start marker inside the quiet window, is dropped with the rest of its
    chunk (it is the tail of a paste whose start was lost). For 200 ms after any paste only Ctrl-C passes. The three
    reproducers of the review (`...201~y...201~`, `/approval full-auto confirm` then Enter, a prompt then Enter) are
    tests, as is every split of them across chunks.
* **The gate always fits.** The question is built to the terminal's rows (`gate-plan.ts`): the title, the tool, the
  summary (3 rows), the warnings, the reason, the paths and the key legend are pinned; the command or diff gets the
  rest, cut as head and tail with "N lines hidden" in the middle. A cut question is marked incomplete, `a` is not
  offered for it, and `v` opens a pager over the whole text (Up/Down/PgUp/PgDn/Home/End; Esc leaves the pager, it does
  not deny). The elapsed-time ticker does not run while a question is open (nothing else on screen changes, so there
  is no redraw that could repeat scrollback), and otherwise updates inside the live region at most once a second.
* **The live answer is cut to the rows.** The live region holds at most `rows - 6` rows (never fewer than 4), counted
  after wrapping; older text moves to scrollback once and is never drawn again. The cut is made again when the window
  is resized. A live region as tall as the terminal would make Ink clear and redraw it, repeating scrollback, which is
  what the rule prevents.
* **Who speaks, in plain mode.** User text starts with "You:" and the model's with "Assistant:". Every row of a real
  question starts with the program's own tag `[GATE]`; a line of model or user text that starts like one (that tag in
  any case, spacing or full-width form, or one of the rail glyphs) has its first character replaced by a visible mark
  (`neutraliseMarks`).
* **Trust is asked on request, by `/trust`** (`trust-offers.ts`, `TrustQuestion` in `Gate.tsx`). While the session
  starts, the callbacks compose is given record what the project offered (the rules, or the files with sizes, escaped
  previews and the digest) and answer no. `/trust` shows it through the display and the scrubber, capped by the
  rows; it defaults to no, accepts only `y` after the quiet period (no `a`, paste ignored), and when the text did not
  fit, only after the pager reached the end. On yes the store records the pair, and the runtime is opened again with
  the same session id (the old session is closed first, its lock is released).
* **Scrubbing is its own layer.** `scrub` does not depend on Ink's sanitiser; `scrub-load-bearing.test.tsx` replaces
  Ink's with the identity and sends hostile text through every path. It also replaces lone surrogates and the
  supplementary variation selectors, and keeps at most three combining marks on a character.
