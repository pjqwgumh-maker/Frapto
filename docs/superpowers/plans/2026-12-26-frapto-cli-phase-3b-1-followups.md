# Frapto CLI Phase 3b-1: follow-ups

Written at the end of Phase 3b-1 (Task 17). Plan: `2026-12-26-frapto-cli-phase-3b-1.md`. Phase base: `380ead1` (the plan
commits come after it). User guide and security model: [`docs/cli.md`](../../cli.md); protocol:
[`spec/app-server.protocol.md`](../../../spec/app-server.protocol.md).

**State: implementation complete (Tasks 1-16 reviewed with fix rounds, Task 17 is this documentation), automatic checks
green as listed in section 1. The manual acceptance (section 2) has NOT been done, nothing in section 4 has been tried,
and the whole-branch review is still pending.** Nothing below is a claim that a real terminal, a real provider, another
operating system, a Tauri shell or the `bun` binary works with `app-server` or with compaction.

## 1. Automatic verification (the plan's 完了条件, run at Task 17)

Environment: Linux x86_64 (kernel 6.18), Node 22.23.5, pnpm 10.28.0, Go 1.24.7, bun 1.4.4 (present here, so the e2e suite
runs its bun tests; CI has none). Everything ran as root in a sandbox. Exit codes are those of the raw binaries.
`rm -rf packages/*/.vitest apps/cli/.vitest` ran before the verification.

| Plan command (完了条件)                                              | Real command used                                                                 | Result |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------ |
| `pnpm install --frozen-lockfile`                                     | same                                                                              | exit 0 (nothing had to be downloaded, so a cold install from the network is not shown by this run) |
| `pnpm lint`                                                          | `/tmp/.../verify.sh` (raw `pnpm lint`)                                            | exit 0 |
| `node_modules/.bin/prettier --check .`                               | same, at the end of Task 17 after the documents were written                      | exit 0 (with `pnpm lint`, `pnpm -r typecheck`, `pnpm gen:check` and `pnpm gen:appserver:check` re-run after the documents were written: all exit 0) |
| `pnpm -r typecheck`                                                  | `verify.sh`                                                                       | exit 0 |
| `pnpm -r test`                                                       | each package's `pnpm test` in turn by `verify.sh` (heavy ones not in parallel)    | agent-core 2529 passed (6 skipped), api-client 70, app-server-client 88, app-server-protocol 442 (this was run while the docs tests of Task 17 were red, see below; the final count is in the next row), relay-client 177, relay-testkit 58, ui 44, apps/cli 1298, relay-desktop 657; 0 failed except the intentionally red docs tests |
| the protocol package after the documents were written                | `pnpm --filter @frapto/app-server-protocol test`                                  | 12 files / 455 tests passed, 0 failed, exit 0 (the 13 docs tests of Task 17 included) |
| `pnpm test:scripts`                                                  | `node --test scripts/*.test.mjs` (in `verify.sh`)                                 | 132 pass, 0 fail |
| `pnpm check:pins`                                                    | same                                                                              | exit 0 |
| `pnpm gen:check`                                                     | same                                                                              | exit 0 |
| `pnpm gen:appserver:check`                                           | same (it deletes `spec/app-server.schema.json`, regenerates it through Vitest and compares with `HEAD`) | exit 0 |
| `pnpm --filter relay-desktop build && pnpm check:notice`             | same                                                                              | exit 0, exit 0 |
| `pnpm build:cli && pnpm licenses:cli:check && pnpm check:cli-bundle && pnpm check:cli-notice` | each separately, same commands                       | exit 0 for all four |
| No new dependency                                                    | `git diff 380ead1 HEAD -- pnpm-lock.yaml`                                         | only importer entries for the two new workspaces (`packages/app-server-protocol`, `packages/app-server-client`) and the `workspace:*` links in `apps/cli`; the same `@types/node`, `typescript`, `vitest` versions the other packages use; no `packages:` / `snapshots:` entry changed |
| No Go / `relay/` change                                              | `git diff --stat 380ead1 HEAD -- relay/`                                          | empty |
| `spec/` only gained the app-server files                             | `git diff --stat 380ead1 HEAD -- spec/`                                           | `app-server.protocol.md` and `app-server.schema.json` (new), nothing else |
| `pnpm e2e:cli`, three runs in a row                                  | same, three times                                                                 | 3 of 3 exit 0 (the chain also ran `pnpm install`, `gen:*`, builds and notices before them). Each run: apps/cli e2e 14 files / 183 tests passed, relay-client `test:real` 11, relay-testkit `test:real` 26. They ran one after another on a machine that was otherwise idle; none of them was run under load |
| TDD of the documents (Step 1/2 of Task 17)                           | `pnpm --filter @frapto/app-server-protocol test docs`, before the documents were written | RED: exit 1, 13 failed / 14 passed (cli.md app-server section, security model, follow-ups document, CLAUDE.md, README); then GREEN, see the protocol row above |
| No leaked processes / files                                          | `pgrep -fa 'vitest\|frapto-relay'`, `ls /tmp \| grep -c frapto`                   | after the three e2e runs: `pgrep` found no live `vitest` or `frapto-relay` process (one defunct `vitest-watchdog` zombie entry of an earlier run was in the process table and cannot be stopped from here), `ls /tmp | grep -c frapto` printed 0 |

What this table does **not** show: that `cli.yml` runs (it has never run on GitHub: nothing was pushed), anything on
Windows or macOS, anything with a real provider, a real terminal, a Tauri shell or the `bun` binary (section 4).
The per-package unit tests ran on this machine's load of the moment; two earlier tasks recorded load-dependent timeouts
(M11 of the Task 11/12 review, fixed in Task 6/12 by lengthening timeouts; no failure was seen in this run).

### Plan targets (完了条件) against what was run

| Target | Where it is checked | State |
| --- | --- | --- |
| `app-server` 1: stdout is only one JSON per line (all bytes) | `apps/cli/e2e/appserver.e2e.test.ts` (`a hostile byte stream does not stop the server and stdout stays clean`), `lifecycle.test.ts`, `hygiene.test.ts` | ran green in `pnpm e2e:cli` and the unit run |
| 2: approval is rejected on no answer, late, duplicate, forged, disconnect | `approvals.test.ts`, e2e `closing stdin during an approval ...` | ran green |
| 3: stdin EOF / SIGTERM / SIGHUP leave no child process and no lock file | `lifecycle.test.ts`, e2e `closing stdin mid-command ...` (**Linux only: /proc**) | ran green on Linux; **SIGKILL of the server leaves shell children (documented limit, pinned by `SIGKILL of the server`)** |
| 4: memory is bounded with a slow client | `outbox.test.ts`, `server.turns.test.ts`, e2e `a client that never reads ...` (peak memory only, < 450 MB `VmHWM`) | ran green; the in-flight bound is pinned only in `lifecycle.test.ts` |
| 5: protocol, types, schema, spec and client drift fails CI | `schema.snapshot.test.ts`, `docs.test.ts`, `gen:appserver:check` | ran green here; **the CI wiring in `cli.yml` has never run** |
| 6: no token or path in the protocol | `trust.test.ts` allow list, e2e needle scan over stdout, stderr, session files and audit log | ran green |
| compaction 1-7 (valid cut points, failure keeps history, resume, untrusted summary, budget, `-p` beyond the window, `/compact` and `session.compact`) | agent-core and cli unit tests, `compaction.e2e.test.ts` | ran green against the fake upstream; **quality with a real model is UNVERIFIED** |
| 3a carry-overs taken over (value import in `loop.ts`, English matching in `print.ts`, `deniedCount`, total deadline, order-dependent real-relay test) | Tasks 2 and 3 | done; see section 5 for the 3a items that were not taken |
| Out of scope not present (MCP, sandbox, images, `fetch_url` / `web_search`, `tool.output.delta`, `attachments`) | `tool.output.delta` / `attachments` are reserved names only (`-32015` for `attachments`) | not implemented |

## 2. Manual acceptance (for the person; nothing here has been done)

Record the result of each box here, with the date, the OS and what you saw. A box ticked by anyone but a person who
did it on the real thing is a false claim.

- [ ] **Real terminal, Japanese and `NO_COLOR`**: start the TUI in a real terminal with `LANG=ja_JP.UTF-8`, then with `NO_COLOR=1`; run `/compact`; the status line, the "compacting" hint, the stop sentence for `context_full` and the `/status` text read correctly in Japanese and are understandable without colour.
- [ ] **IME and tmux**: type Japanese through an IME (composition, candidate window, full-width characters) in the TUI and inside tmux; long Japanese conversations compact and the transcript shows no mojibake.
- [ ] **Real keychain**: a relay whose provider keys are in the OS keychain still works for `chat` and for a summariser call (`summarizer_route`), on each OS you care about.
- [ ] **Real provider, compaction quality**: with a real relay and a real route (`coding` or similar), run a long task (50 turns or more, or a small `window_tokens`); after a compaction the model remembers what it did (no repeated edits), a cheaper `summarizer_route` costs what you expect, and the summary of a Japanese session is readable Japanese. Record the success criterion you want (open question 7 of the plan).
- [ ] **Real Desktop or a Tauri shell prototype**: implement `Transport` over the sidecar's stdio and run `initialize`, `session.start`, `session.send`, an approval, `session.undo`; reload the WebView (a sudden disconnect) and check that no server and no shell process remains.
- [ ] **Orphans after `kill -9`**: force-kill Desktop, then check that no `frapto app-server` and no running command remains (Linux, macOS, Windows). Record the known limit: SIGKILL of the server itself can leave commands running.
- [ ] **Slow GUI**: stop the WebView's message handling at a breakpoint; the server must cut the connection (exit 5) and the session must resume.
- [ ] **Approval left for 10 minutes**: it is treated as a rejection, the model is told, the screen closes by itself.
- [ ] **`/undo` after a compaction**: undo a compacted turn; the files come back, the summary says "undone", the model does not contradict itself when it edits again.
- [ ] **Windows**: pipes on stdin/stdout, a stop without signals, process-tree stop; the items of section 4.
- [ ] **macOS**: the TUI in Terminal.app and iTerm2, `/proc`-less process-group stop, case-insensitive file system, `app-server` pipes.
- [ ] **Tauri sidecar**: the packaged sidecar starts, its standard streams are the protocol, the stop on window close.
- [ ] **`bun` single-file binary running `app-server`**: stdin reading, signals and the worker; if it does not work, keep "experimental" and record why.
- [ ] **Run `.github/workflows/cli.yml` once** (push is the controller's decision) and record the matrix result on Windows and macOS.
- [ ] **Remove the empty `/.local/share/frapto` directory** left by a 3a review by hand (no command in this plan touches it).

## 3. Relay findings

The Go code is frozen in this phase; these are requests.

1. The CLI has no way to learn the context window of the model a route resolves to. `/admin/v1/models` has
   `context_window`, but mapping route to target to model is heavy. A `context_window` on `GET /admin/v1/routes/<name>`
   or an `X-Frapto-Context-Window` response header would remove the manual `window_tokens` setting.
2. The relay does not fill `usage` in the OpenAI-form stream (3a finding 3); the compaction meter (`ContextMeter`) leans
   on estimates more because of it.
3. A cheap route can be chosen for the summariser, but the CLI cannot see a route's price.
4. `request_too_large` (413) and `context_length` are told apart upstream-dependently; the CLI treats both as a context
   overflow (`isContextOverflow`). `relay/internal/.../classify.go` also marks a 400 as `context_length` by a substring
   match (observation of the Task 3/4 review, Go side, not changed).
5. Client keys (`frk_`) and scopes: `app-server` is a long-lived process that holds the full-power token, a larger risk
   than 3a. Switch the CLI to a `chat` + `tools` key when one exists.
6. `/admin/v1/health` has no `pid` / `started_at` (3a finding 5).
7. Earlier findings of 3a that still stand: no `serve --ephemeral`, `--listen 0.0.0.0` writes an unusable `base_url`, SSE
   `: ping` is dropped upstream of the CLI's idle timer, a 400 carries the upstream's body verbatim, no
   `finish_reason` on a clean `[DONE]` (see the 3a follow-ups, section 3).

## 4. UNVERIFIED (never run here)

- **Windows in every respect**: stdin/stdout pipes, SIGTERM/SIGHUP (no such signals), process-tree stop, `ComSpec`
  shell, `.cmd` spawning in the Node transport of the client, `cwd` values starting with `\\` (refused by design, never
  tried), the POSIX `VAR=1` syntax of `pnpm gen:appserver` (the script `gen:appserver` does not run on Windows as
  written), path rules, ACLs.
- **macOS**: `/proc`-less process stop (process group only), Terminal.app / iTerm2, case-insensitive paths; the e2e
  files for `app-server` read `/proc` and are Linux only (older e2e files have no skip on other systems).
- **`.github/workflows/cli.yml` has never run on GitHub** (nothing is pushed): the Linux `gen:appserver:check` step, the
  new package tests in the matrix and the Windows/macOS legs are unexecuted.
- **Real providers**: compaction quality and cost with a real model and a real `summarizer_route`; whether a summary of
  Japanese work stays Japanese; real routes' context windows; `eval --route`.
- **The Tauri shell and a real Desktop client**: the `Transport` over a sidecar is an interface only.
- **The `bun` single-file binary running `app-server`** (stdin, signals, workers); the binary itself is experimental.
- **Real terminals**: Japanese IME, tmux, `NO_COLOR` and Japanese in a real terminal for the new `/compact` texts (the pty
  driver only), gnome-terminal and macOS terminals.
- **Real keychain** with the summariser path.
- **Node 20** (`engines` says `>=22.12`), other architectures, a real npm tarball install on another machine.
- **Non-root runs** of the EACCES tests (this sandbox is root; they skip as root).
- **SIGKILL of the server**: orphaned shell commands are a known limit; what a real Desktop does about them is untried.
- **Not probed in the reviews** (listed so nobody assumes they were): `trust.grant` TOCTOU with a changing file,
  handler timeout with a fake clock, flood caps, nested forbidden-name mutants (Task 11/12); a real-shell process-leak
  probe through `app-server` (Task 13; the e2e of Task 16 covers EOF, not every path); Ctrl-C during a compaction in a
  pty (Task 7/16 leftover); crash and signal during a compaction or undo (Task 14 M13, partly probed).
- **Timing**: the 5 s stop and the 3 s writer flush are measured on Linux only; the approval-timeout e2e needs at least
  10 s; the flood e2e pins peak memory (< 450 MB) only, which depends on the garbage collector.

## 5. Carried over (the plan's table, with what happened)

| 3a item | Plan said | Result |
| --- | --- | --- |
| `loop.ts` imported relay-client error classes by value | take over (Task 2) | done: `detailCode` / `classifyBackendError`; other `instanceof` of backend errors remain outside the loop (`main.ts`, `eval/run.ts`; Task 2 M9) |
| `print.ts` matched English texts for `length` / `content_filter` | take over (Task 2) | done: typed `stop_detail` (the `-p` JSON gains `stop_detail`, `version` 1, additive) |
| `deniedCount` | confirm only | pinned by tests; `docs.test.ts` pins the sentence in the protocol |
| total-time deadline | take over (Task 3) | done: `totalTimeoutMs` default 20 min, wall clock including consumer time; **not wired to a CLI option**; no real-relay test of the deadline |
| order-dependent real-relay test | take over within 1 hour (Task 3) | cause found and closed (latent hazards; not reproducible in about 70 seeds); a later flake (Task 16) was bun-only wall-clock asserts, removed |
| Windows / macOS CI never ran | postpone | still true (section 4) |
| `relay-desktop` E2E harness into `relay-testkit` | postpone | untouched; do it before the Phase 4 Desktop work |
| taint never engages (no external tools) | postpone, but verify the interaction | `compaction keeps tainted` family (`loop.compaction.adversarial.test.ts`) uses a synthetic external tool; real external tools arrive with MCP / `fetch_url` (3b-2 or later) |
| Relay `serve --ephemeral`, client keys, scopes, `usage`, SSE ping | postpone (Relay findings) | section 3 |
| Shadow Git checkpoints, bundled ripgrep, `optionalDependencies`, npm publish, signing | postpone | untouched; nothing is published |
| `bun` binary (about 105 MB, experimental) | postpone; `app-server` unverified | stated in `docs/cli.md`, the protocol notes and section 4; the owner decides whether Desktop bundles the CLI (spec 8.1) |
| Minors of 3a Tasks 7-13 (`/dev/shm`, working directory, ...) | postpone | unchanged; those that touched files this phase changed are re-listed in section 6 |
| `/.local/share/frapto` empty directory | manual | section 2, last box |
| Decisions the owner still has to take (plan, "未解決の確認事項") | the owner | process granularity (1 process, up to 8 sessions), 600 s approval timeout, default summariser route, whether to expose `trust.grant` at all (now off by default), draft status of protocol v1, single-binary size and bundling, success criterion for compaction, whether the Relay findings become a plan before Phase 4 |

**TODO for Phase 4 / 3b-2 (found by the whole-branch review):** (a) the SIGKILL orphan problem has no real fix yet:
export the child's pid and a close-and-wait from `@frapto/app-server-client/node`, and mark the shell tool's children
with an environment marker so a host can sweep them (group kills do not work, children are in their own session,
`agent-core/src/shell/exec.ts`); the earlier advice to kill the server's group was wrong and was removed from the docs.
(b) Duplicated constants: the approval timeout 600 s in `limits.ts:31`, `args.ts:33`, `lifekit.ts:197`;
`MAX_WARNING_CHARS` in `hygiene.ts:49` and `limits.ts:91`; `MAX_TIMER_MS` three times. (c) No test ties the timeout chain
together (client 30/60/180 s, server handler 150 s, summariser 120 s). (d) `isSafeCut` duplicates `openBefore` in
`select.ts`. (e) An interrupted compaction answers `failed` (documented in the spec).

Deliberate deviations from the plan that later work should know about: `window_tokens` has no automatic source (Relay
finding 1); `SERVER_HANDLER_TIMEOUT_MS` is 150 s (plan said 60 s) so that a compaction can finish; `trust.grant` is off
by default and needs `[app_server] allow_trust_grant = true` in the person's own `cli.toml`; `MAX_BUNDLE_SIZE` was
raised from 1.7 MB to 1.85 MB for the server code; `compaction_failed` gained an optional `usage` and
`@frapto/relay-client` gained the additive export `proxyFreeFetch`; the transcript has an extra `summary` item kind;
`session.start` accepts a `cwd` only if it is not `/` and not inside Frapto's own folders (the home directory is still
allowed, as in the TUI).

## 6. Open minors of the reviews

Source: the review files under `.superpowers/sdd/2026-12-26-frapto-cli-phase-3b-1/` (not committed) and the ledger
there. Items fixed in a fix round are not listed; the rest are listed as the reviews and the ledger recorded them. This
list was not re-checked line by line against the final tree.

**Tasks 1-2 (task-12-review.md):** M1 `MAX_SEND_TEXT_BYTES` is pinned by value, not by its relation to the line limit
(a 512 KiB text full of quotes can exceed 1 MiB once escaped; the client reports it as an rpc failure, Task 15 M7); M2
`gen:appserver:check` passes for a staged-but-uncommitted schema (CI is unaffected); M3 client files not reachable from
`index.ts` are not boundary-scanned, symlinked directories are skipped in the protocol scan; M4 the error classifier does
not survive `structuredClone` / workers; M5 the TUI lost the tool-call limit number; M6 the reducer's `DETAIL_NOTICE`
is a plain object (a `__proto__` code gives a non-string); M7 `context_full` is suppressed on an `error` stop; M8 test
gaps found by mutants; M9 other `instanceof` of backend errors outside the loop.

**Tasks 3-4 (task-34-review.md):** M3 summary role-lookalike lines in the fence; M7b / M10 / M11 timer and refresh
edge cases (`refreshing` promise that never settles, total timer `unref`); M2 the file-list header's wording; M6 no
pre-check when the kept tail alone exceeds the budget; M8 `iterator.return()` only when `done` is undefined; M11
(Go side) `classify.go` marks a 400 as `context_length` by substring.

**Task 5 (task-5-review.md):** M4 `runTurn` during a manual compaction throws a `TypeError` with an English text (the
app-server pre-checks busy states); M5 summariser `meta` events are dropped, a summariser context overflow is reported as
`summarizer_failed`; M7 a history not built from empty has no `state.trace`; M9 `-p` printed the budget sentence for
`context_full` (fixed in Task 7); M10 after abort / `context_full` the history ends with the no-reply marker; M11 an
abort after a paid summary writes no usage record; M12 an equivalent mutant.

**Task 6 (task-6-review.md):** M1 the bare-marker difference between live history and replay (169 of 2000 fuzz seeds;
cannot produce an invalid history; seen again in Task 7 M3); M2 a shell-only turn is recorded as undone and dropped from
the model's memory (the TUI says so); M3 mutant survivors (R21 summary size not counted when trimming, R34 `state.trace`
on resume); M4 `reloadHistory` drops the warnings of a damaged compaction record; M5 old `usage` records are not
plausibility-capped (forged records of 1e9 can block a session under a token budget); M6 live and resumed totals can
disagree for an implausibly large summariser usage; M8 the TUI / app-server idle-only rules are what keep `/compact` and
`/undo` apart (no check inside `runUndo`).

**Task 7 (task-7-review.md):** M3
see Task 6 M1; M4 `summarizer_usage` excludes failed summariser calls, `usage` includes them; M5 `compactions` in `-p`
counts summaries and elisions, `/status` counts summaries only; M6 a thrown bug in compaction leaves the "Ctrl-C cancels"
hint until the next event; M7 lowering `summary_max_tokens` makes an existing longer summary be ignored on resume with a
warning and the whole history returns; M8 `stop_reason: "budget"` is reused for `context_full` (`stop_detail`
disambiguates; `--help` and `exit.ts` comments do not mention it); M10 test gaps
(route-check path, 512 KiB cap, 3 s timeout, `route:` prefix; no cli-level undo-after-real-`/compact` test). Not
covered: Ctrl-C during a compaction in a pty.

**Tasks 8-10 (task-810-review.md):** M1 unknown-id and `id: null` response floods are neutral (no fatal, no output); M2 any
valid notification resets the consecutive-error counter (49 bad + 1 notification forever never ends the connection; also
Task 15 client side); M3 patterns are compiled without the `u` flag while JSON Schema consumers use unicode mode; M4 the
emitted schema inlines shared sub-schemas (no `$defs`, up to megabytes at depth 14); M5 `write_closed` closes the peer
without `onFatal`; M6 duplicate-key (last wins) parser differential note; M7 own `__proto__` keys survive in open data;
M8 `undefined` property values in a handler result become `-32603`; M9 mutant survivors (lone-surrogate key in
`unknown()`); J20 / E2 / E3 / E5 / F5 / F10 as listed in the review file.

**Tasks 11-12 (task-1112-review.md):** 4 `trust.grant` has no human factor (sha only, now off by default); 5 any
absolute existing directory is a workspace (home root allowed, `/` and Frapto's folders refused); 6 defence-in-depth
checks not tested separately (schema rejects first); 7 transcript cut-before-render mutants survive for assistant, tool
and summary items; 8 prose drift between the notification "Main members" table and the schema (now partly covered by
the member-table tests of `docs.test.ts`); 9 no capabilities / client name in `initialize`, exact-match versioning, open
results with closed enums (a newer server value breaks an old client's validator); 10 committed tests use a fake
`Runtime`, with no real `compose` in the app-server unit tests (the e2e of Task 16 uses the real one); 11 a load flake of a
protocol test (`methods.test.ts`, 5 s default timeout under heavy load; recorded by the review, not re-checked here).

**Task 13 (task-13-review.md):** M6 `approval.request.canRemember` is not pinned to the loop's value in a test; M7 the
approval id regex check is partly dead defence; M8 outbox mutant survivors (coalesce-path overflow, `#tail` after a
send); M9 outgoing notifications are validated only in dev / tests (`checkNotifications`), and only non-delta ones are
schema-checked in production; M10 `compaction.*` of a fresh session says turn 1; M11 `setApproval full-auto` with
`confirmFullAuto` is available to the client (same gate as the TUI, by decision); under back-pressure a response frame can
overtake queued notifications across turns (ledger).

**Task 14 (task-14-review.md):** M1 SIGKILL of the server leaves shell children (documented in this phase); M2 the
`check-cli-bundle` ink-free check is shallow; M3 mutant survivors (queued input at the end, `peer.close` at the end, timer
`unref`, audit cause text, `approvalMode` to compose, `setRedact` with a token from `relay.json`); M4 an unterminated
final line at EOF (the review found it dropped; the ledger and the guide say a complete last line is handled now); M5 early / late signal windows
(handlers are installed about 100 ms after start; documented); M6 a signal stop exits 0 (judgement: a client cannot tell a
graceful stop by the code); M7 `-p` / `--version` start 3-8 ms slower; M8 a partial last frame can remain when the process
leaves with undelivered writes (documented); M9 a crash does not close sessions in an orderly way (documented); M10 a
stdin error is treated as end of input; M11 `NODE_OPTIONS` preloads run before the guard (documented as "clean
`NODE_OPTIONS`"); M12 a TTY on stdin is accepted; M13 a signal during a compaction or undo was only partly probed.

**Task 15 (task-15-review.md):** M1 `approve_always` is forwarded when `canRemember` is false (the server downgrades it);
M2 stderr is raw peer text and reaches the host; M3 `closed` waits for all stdio, not for the exit (a grandchild that
inherited stdout delays it); M4 `close()` only ends stdin, `kill()` signals the direct child only; M5 `NODE_OPTIONS` /
`LD_*` are passed to the child verbatim (nothing enforces a clean one); M6 server junk is invisible and, interleaved with
valid frames, never fatal; M7 an oversized local `session.send` line fails typed as an rpc error; M8 awaiting
`turn.completed` without reading `events` buffers up to 10,000 events and then fails the turn `client_overflow`; M9 the
memory transport's `Array.shift()` is O(n). Left after the fix round: the consecutive-error counter resets on valid
frames; late events of a timed-out turn can adopt the next turn number until `session.send` answers.

**Task 16 (task-16-review.md):** the new e2e files read `/proc` without a Linux guard (older e2e tests also lack one);
`disposeAppServers` clears its bookkeeping only after `disposeAll()` (use try/finally); the flood test pins only peak
memory; the in-flight bound is pinned in `lifecycle.test.ts` only; the laundering test exists twice on purpose; the
minimum-tests floor (the ledger records floors 178/183 over 14 files) equals the exact count, so any added test needs the floor raised.
`auto_compact = false` with a `context_length` rejection exits 4 without compaction; EOF during an approval is logged as a
cancelled tool result plus an interrupted turn.

## 7. Review Focus to tests

The 13 items of the plan's Review Focus, each with tests that exist today. "Exists" was checked by a test
(`docs.test.ts`: the file exists and contains the title) and by `grep` over the test sources at Task 17; "passes" is the
result of the unit and e2e runs in section 1. The plan names some tests by the title it planned; the implementers renamed
many, so this table lists the titles as they are now. Where no test matches the planned wording one to one, the nearest
existing test is listed and the gap is said under the table.

| # | File | Test title (as written in the source) |
| - | ---- | ------------------------------------- |
| 1 | `packages/app-server-protocol/src/schema.test.ts` | `fuzz: random values never throw and never echo input` |
| 1 | `packages/app-server-protocol/src/framing.test.ts` | `a split at EVERY byte position gives the same lines as no split` |
| 1 | `packages/app-server-protocol/src/framing.test.ts` | `an oversized line is reported as soon as it is known to be too long, before its newline` |
| 1 | `packages/app-server-protocol/src/jsonrpc.fuzz.test.ts` | `random byte streams and mutated messages: the invariants hold` |
| 1 | `apps/cli/e2e/appserver.e2e.test.ts` | `a hostile byte stream does not stop the server and stdout stays clean` |
| 2 | `packages/app-server-protocol/src/jsonrpc.test.ts` | `a request id already in flight is refused, with a null id, and the first one is not affected` |
| 2 | `packages/app-server-protocol/src/jsonrpc.test.ts` | `1 and "1" are different ids` |
| 2 | `packages/app-server-protocol/src/jsonrpc.test.ts` | `a response to an unknown id is dropped and counted, with no reply of any kind` |
| 2 | `packages/app-server-protocol/src/jsonrpc.test.ts` | `a response with both result and error is invalid: dropped, counted, and the request keeps waiting` |
| 2 | `apps/cli/e2e/appserver.e2e.test.ts` | `ids: a duplicate in-flight id is refused, 1 and "1" are different, a forged approval response changes nothing` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `an approval that is not answered in time is rejected` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `a late answer after the timeout changes nothing` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `the second answer to the same approval is ignored` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `an interrupt (the turn's signal) rejects the pending approval and tells the client` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `EOF with a pending approval rejects it (disconnected), the tool is not run, and the turn is told to stop` |
| 3 | `apps/cli/src/appserver/approvals.test.ts` | `approve_always on a request that cannot be remembered is a plain approve` |
| 3 | `apps/cli/e2e/appserver.e2e.test.ts` | `closing stdin during an approval leaves the file unchanged and no process` |
| 4 | `packages/app-server-protocol/src/framing.test.ts` | `a writer that stops draining holds at most the bound and reports overflow once` |
| 4 | `apps/cli/src/appserver/outbox.test.ts` | `nothing but message.delta is ever joined or dropped` |
| 4 | `apps/cli/src/appserver/server.turns.test.ts` | `numbers the notifications of a session 1, 2, 3 ... with no gap and no repeat, per session` |
| 4 | `apps/cli/src/appserver/server.turns.test.ts` | `a client that stops reading is cut off once: every turn aborted, every question rejected, onFatal once` |
| 4 | `apps/cli/e2e/appserver.e2e.test.ts` | `a client that never reads does not make the server grow without bound` |
| 5 | `apps/cli/src/appserver/lifecycle.test.ts` | `EOF ends every turn, kills the shell groups and exits 0` |
| 5 | `apps/cli/src/appserver/lifecycle.test.ts` | `SIGTERM and SIGHUP stop like EOF; the second signal exits at once` |
| 5 | `apps/cli/src/appserver/lifecycle.test.ts` | `EPIPE on stdout ends the server without a crash report on stdout` |
| 5 | `apps/cli/e2e/appserver.e2e.test.ts` | `closing stdin mid-command leaves no process and the session resumes` |
| 5 | `apps/cli/e2e/appserver.e2e.test.ts` | `SIGKILL of the server: the session file is valid and resumes (the running command may survive: documented limit)` |
| 6 | `apps/cli/src/appserver/hygiene.test.ts` | `console.* and process.stdout.write after startup go to stderr` |
| 6 | `apps/cli/src/bundle.test.ts` | `the bundle has no stdout write outside the frame writer` |
| 6 | `apps/cli/src/crash.test.ts` | `a crash prints nothing on stdout: it only listens to it (app-server owns the protocol stream)` |
| 6 | `apps/cli/e2e/appserver.e2e.test.ts` | `a console.log or process.stdout.write in the running server goes to stderr, never to stdout` |
| 7 | `apps/cli/src/appserver/trust.test.ts` | `config.get and trust.get are built from an allow list` |
| 7 | `apps/cli/e2e/appserver.e2e.test.ts` | `no byte of the protocol, stderr or the session files contains the relay token or the canary keys` |
| 8 | `packages/app-server-protocol/src/schema.snapshot.test.ts` | `the committed schema equals the emitted schema` |
| 8 | `packages/app-server-protocol/src/docs.test.ts` | `every name is documented, and every documented name exists` |
| 8 | `apps/cli/src/appserver/events.test.ts` | `every AgentEvent maps to a notification that validates against its schema` |
| 8 | `packages/app-server-client/src/client.test.ts` | `the client rejects a response that does not match the schema` |
| 9 | `apps/cli/src/appserver/server.test.ts` | `the same session cannot be resumed twice (lock)` |
| 9 | `apps/cli/src/appserver/server.test.ts` | `a ninth session is refused` |
| 9 | `apps/cli/src/appserver/server.turns.test.ts` | `a second send while the turn runs is turn_in_progress; after the turn it works again` |
| 9 | `apps/cli/src/appserver/server.ops.test.ts` | `a second compaction at the same time is turn_in_progress` |
| 9 | `apps/cli/e2e/appserver.e2e.test.ts` | `two sessions in two directories run at once and the events do not mix` |
| 10 | `packages/agent-core/src/context/select.test.ts` | `property: for every cut point the compacted history is valid` |
| 10 | `apps/cli/src/appserver/server.ops.test.ts` | `an interrupt aborts a compaction that is running; the session is usable afterwards` |
| 10 | `packages/agent-core/src/loop.compaction.test.ts` | `keeps the request of a turn in progress by its record number, and the limit per turn starts again with every turn` |
| 11 | `packages/agent-core/src/loop.compaction.adversarial.test.ts` | `does not change a permission decision: the same call is asked the same way with and without it` |
| 11 | `packages/agent-core/src/loop.compaction.adversarial.test.ts` | `keeps tainted as it was, for a summary and for elision` |
| 11 | `packages/agent-core/src/context/message.test.ts` | `picks a boundary that is not in the body, even when the first guesses are` |
| 11 | `apps/cli/e2e/compaction.e2e.test.ts` | `a model that obeys an instruction laundered through a summary is still denied by policy` |
| 12 | `packages/agent-core/src/loop.compaction.test.ts` | `at most three automatic compactions per turn` |
| 12 | `packages/agent-core/src/loop.compaction.test.ts` | `a failing summariser is not called again on every model call, only after the history has grown` |
| 12 | `packages/agent-core/src/loop.compaction.test.ts` | `the summariser call is counted in the session budget and in turn_completed.usage` |
| 12 | `packages/agent-core/src/context/compact.test.ts` | `an ineffective summary (not smaller) is rejected` |
| 13 | `packages/agent-core/src/loop.compaction.test.ts` | `a failure below the hard ratio goes on with the turn: the model is called with the history as it was` |
| 13 | `packages/agent-core/src/session/compaction.test.ts` | `a crash between the summary and its record leaves the old history on resume` |
| 13 | `packages/agent-core/src/session/compaction.test.ts` | `resume replays a compaction to the same history` |
| 13 | `apps/cli/src/appserver/server.ops.test.ts` | `a fully undone turn is recorded in the log, and the history is reloaded (once)` |

Gaps in the mapping, stated plainly:

- Several planned titles do not exist as written (for example `deltas are coalesced and nothing else is dropped`,
  `every byte on stdout is one JSON object per line`, `undo, compact and setApproval need an idle session`,
  `abort during the summary leaves the history untouched`, `every failure leaves the exact previous history`,
  `compaction keeps tainted`, `an injected instruction in a summary does not change a permission decision`). The
  table lists the nearest existing tests; whether their combined power equals the planned test is a judgement the
  whole-branch review should make, not something this table proves.
- Item 3, `canRemember: false` on the **client**: the client forwards `approve_always` (Task 15 M1); a test of
  the server's downgrade exists (`approvals.test.ts`), none of the client side.
- Item 4, "1 turn of 100,000 notifications" is covered by the flood e2e only for peak memory, not for time.
- Item 6, the e2e pins stdout by scanning the bytes of the runs that the tests start; there is no single test titled "every
  byte on stdout is one JSON object per line"; the byte scan is inside the e2e harness.
- Item 10, a "pinned user message" cut test is the `keeps the request of a turn in progress ...` test; the abort case
  during the summary is `loop.compaction.test.ts` (`until-abort` / `ignore-abort` cases) plus the server test above.
- Item 9, `undo, compact and setApproval need an idle session`: the TUI test `/undo and /compact do not run at the same
  time` and `server.ops.test.ts` (compaction) exist; a search found no test of that name for `setApproval` / `setRoute`
  on a busy session (a test of another name may cover it; not checked).
