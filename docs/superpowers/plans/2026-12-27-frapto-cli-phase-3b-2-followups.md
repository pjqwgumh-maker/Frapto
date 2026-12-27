# Frapto CLI Phase 3b-2: follow-ups

Written at the end of Phase 3b-2 (Task 17). Plan: `2026-12-27-frapto-cli-phase-3b-2.md`. Phase base: `afaffff` (the plan
commits come after it). User guide, security model and the stated limits: [`docs/cli.md`](../../cli.md); the tools:
[`docs/tools.md`](../../tools.md); protocol: [`spec/app-server.protocol.md`](../../../spec/app-server.protocol.md).

**State: implementation complete (Tasks 1-16 reviewed with fix rounds, Task 17 is this documentation and three small
fixes), automatic checks as listed in section 1. The manual acceptance (section 2) has NOT been done, nothing in
section 4 has been tried, and the whole-branch review is done (see 8).** Nothing below is a claim that a real terminal,
a real provider, a real MCP server, a non-root user, macOS or Windows works with the MCP client, the sandbox or the
media tools. The only sandbox that was ever run is bubblewrap 0.9.0 on Linux, as root.

## 1. Automatic verification (run at Task 17)

Environment: Linux x86_64 (kernel 6.18), Node 22, pnpm 10.28, Go 1.24, bubblewrap 0.9.0 at `/usr/bin/bwrap`, root.
Exit codes are those of the raw binaries. `rm -rf packages/*/.vitest apps/cli/.vitest` ran before the verification.

| Plan command (完了条件) | Real command used | Result |
| --- | --- | --- |
| `pnpm lint` | raw `pnpm lint` in `verify.sh` | exit 0 |
| `node_modules/.bin/prettier --check .` | same, re-run after the documents were written | exit 0 (final run, after the follow-ups document was written) |
| `pnpm -r typecheck` | `verify.sh` | exit 0 |
| `pnpm -r test` | each package's `pnpm test` in turn | agent-core 3474 passed (6 skipped), api-client 70, app-server-client 110, app-server-protocol 465, relay-client 277, relay-testkit 58, ui 44, apps/cli 1580 (47 of them are `docs.mcp.test.ts`), relay-desktop 657; 0 failed in the final runs. The first run of the protocol package failed one docs test (`CLAUDE.md: commands, layout and the current plan` wanted the full file name of the 3b-1 follow-ups; and the SIGKILL passage had lost the "group kill does not reach" sentence): fixed in the documents, re-run green |
| `pnpm test:scripts` | `node --test scripts/*.test.mjs` | 136 pass, 0 fail |
| `pnpm check:pins`, `pnpm gen:check`, `pnpm check:notice` | `verify.sh` | exit 0, exit 0, exit 0 |
| `pnpm gen:appserver:check` | same | exit 0 |
| `pnpm build:cli`, then `pnpm e2e:cli` | same | build exit 0; e2e exit 0: apps/cli 18 files / 254 tests, relay-client `test:real` 11, relay-testkit `test:real` 26. The first e2e run failed 5 media tests that pinned the old behaviour (an empty `generated/` left after an unknown outcome); the tests were changed to expect that the directory is gone, then 3 files all green |
| TDD of the code fixes (Task 17) | the test run before each fix | RED seen for: the timeout footer (`runCommand.sandbox.test.ts`), the error `type` that is the token (`media.test.ts`), the empty output directory (`generateImage.test.ts`, `generateVideo.test.ts`). The two id tests (`ids that are the token`) were written after the guard: mutation-checked (removing the guard fails both) |
| TDD of the documents | `docs.mcp.test.ts` | RED first (the test could not import the key sets), then GREEN; mutation-checked (removing a documented key or a limit phrase fails it) |
| No new dependency, no Go / `relay/` change | `git diff afaffff HEAD -- pnpm-lock.yaml relay/` | no change in Task 17 |
| New tests 5 times under 4 busy loops | `runCommand.sandbox`, `generateImage`, `generateVideo` (95 tests), relay-client `media.test.ts` (29), `docs.mcp.test.ts` (47), each 5 times in turn while 4 `while :; do :; done` loops ran (killed by pid) | 5 of 5 all passed, 0 failures |
| No leaked processes / files | `pgrep -fa 'vitest\|frapto-relay\|bwrap\|fakeServer\|fakeMcp'`, `ls /tmp /var/tmp \| grep -c frapto` | after the runs: `pgrep` found no `vitest`, `frapto-relay`, `bwrap`, `fakeServer` or `fakeMcp` process; `ls /tmp /var/tmp \| grep -c frapto` printed 0 | |


What this does **not** show: that `cli.yml` runs (never run on GitHub), anything on macOS or Windows, anything as a
non-root user, anything with a real provider, a real MCP server, a real terminal, a Tauri shell or the `bun` binary
(section 4).

## 2. Manual acceptance (for the person; nothing here has been done)

Record the result of each box here, with the date, the OS and what you saw. A box ticked by anyone but a person who
did it is not a result.

- [ ] A real MCP server (for example a file or git server) in `[mcp.servers.*]`: its tools appear as `mcp__<server>__<tool>`,
      a call asks in `full-auto`, `/mcp` shows state and "not sandboxed" when it is not.
- [ ] `[sandbox] mode = "auto"` on a machine with bubblewrap as a normal user (not root): `/sandbox` says what the
      self-test found; a write outside the project fails; `~/.ssh` is not visible.
- [ ] `mode = "required"` on a machine without bubblewrap: a command is refused, no server starts.
- [ ] macOS with `sandbox-exec` (the profile has never been run) and Windows (no sandbox): the CLI says `none`.
- [ ] `generate_image` against a real relay with a real image provider: a file appears in `generated/`, the approval
      shows the limit, the ledger counts the limit.
- [ ] `generate_video` against a real provider: submit, wait, download; an aborted call asks the relay to cancel once.
- [ ] SIGKILL of `frapto app-server` started through `@frapto/app-server-client`, then `sweepOrphans`: MCP servers and
      commands are gone; on a machine where the host sets no mark they are not (documented).
- [ ] A terminal where an MCP server writes escape sequences in its results and its description: the screen shows none.
- [ ] A TUI approval of an MCP tool and of a media tool: the "external tool (untrusted)" mark and the missing "always".

## 3. Findings about the Relay and the other products (not changed here)

- **The relay's own error texts echo upstream text** on a 400 `bad_request` and in a failed job's message
  (`relay/internal/server/tools.go`, `upstreamMessage`). The CLI treats them as untrusted data (cleaned, the token removed
  by its exact value, cut), but the relay itself could redact provider keys it sees echoed. Go is frozen in this phase.
- **`max_cost_usd` gates the estimate of each target**, not the provider's invoice (see `docs/tools.md` section 6); the
  CLI's wording says so.
- **`relay-testkit` has no media endpoints.** The media tools are tested against a stub and a loopback server; there is no
  test that runs `generate_image` against the real relay with a fake provider through the testkit.
- **Estimate of a video** (`videos:estimate`) returns the dearest non-excluded target's cost; the tool uses only the cost.
- Relay has no client keys or scopes: the token in `relay.json` is full power, and an approved command run as the user can
  read it (documented in the security model).

## 4. UNVERIFIED (nothing here has been run)

- Sandbox: a non-root user (unprivileged user namespaces), macOS `sandbox-exec` (the profile text is pinned by a test, never
  executed; `(allow mach-lookup)` for all services lets a process ask launchd to act outside it), Windows (none), kernels
  where bubblewrap behaves otherwise than 0.9.0.
- Orphan cleanup (`sweepOrphans`, group kills) on macOS and Windows; `taskkill` was never run.
- `TIOCSTI` from inside the sandbox on a real terminal; case-insensitive file systems; the directory-swap race (narrowed).
- Real MCP servers: only the fake server (`fakeServer.ts`) and the scripted ones were used.
- Real image and video providers; the timing of a real video job against `video_max_wait_ms`.
- The `bun` single-file binary with MCP, sandbox or media.
- A terminal's handling of what an MCP server writes (the sanitiser is tested, no terminal emulator was driven).
- `cli.yml` jobs for `sandbox` and `mcp` e2e (never run on GitHub).

## 5. Carry-overs and findings, with the result

Priority: **H** = decide before anything is published or the sandbox is described as protection; **M** = fix in the next
phase; **L** = known, acceptable, document only.

### 5.1 Fixed or documented in Task 17

| Item | Result |
| --- | --- |
| A timed-out (or aborted) sandboxed command was footed "the sandbox did not confirm that the command ran inside it ... may be the sandbox failing to start" | **Fixed** (`runCommand.ts`; RED then GREEN in `runCommand.sandbox.test.ts`): it now says the command was ended by the timeout/abort before the sandbox reported, that it is not confirmed whether it was started inside, and that it was not run without the sandbox. |
| A relay token without the `frl_` prefix that a relay echoes (error `type`, ids) | **Fixed** (`chat.ts` `carriesToken`, `media.ts`; RED then GREEN in `media.test.ts`): the error `type`, a file id and a job id that contain the configured token (exact value) or a token shape are refused; message, attempts and job error text were already cleaned by exact value. The CLI-wide redactor registers the exact token already. Tokens shorter than 8 characters are not matched by value (a relay token is never that short). |
| An unknown-outcome paid POST left an empty output directory | **Fixed** (`generateImage.ts`, `generateVideo.ts`; RED then GREEN): the directory a call made is removed again (best effort, only when empty) after any failed or lost request; the request is still counted and never resent. A folder that was already there is untouched. |
| New files and directories inside `.git/` and `FRAPTO.md` are writable in the sandbox | **Documented** in `docs/cli.md` (limits of the sandbox). The profile was not changed. **M**: protect `.git` as a whole except what git must write (index, objects, refs), and `FRAPTO.md`, or move the sandbox to an allow list of the project. |
| All the limits listed in the Task 17 brief (deny list, absent paths, abstract/unix sockets, `/etc`, rlimits, submodule/worktree hooks, TOCTOU, TIOCSTI, macOS/Windows/non-root, mark evasion, servers ignoring stdin EOF, double-forked daemons, ZWJ, no schema allow-list, secrets straddling a cut, mode change needs a restart, `/opt/homebrew/bin`, key-shaped args, endless lines, real-time back-off, turn-boundary joins, rejected-call and compacted-session taint, in-memory ledger, estimates, no media endpoints in the testkit, the flake) | **Documented** in `docs/cli.md` ("Limits of the sandbox, MCP and generated media"); pinned by `apps/cli/src/docs.mcp.test.ts` so a limit cannot be dropped silently. |
| The keys of `cli.toml` in the docs and in `config.ts` | **Pinned both ways** by `docs.mcp.test.ts` (`KNOWN_PATHS` and `SERVER_KEYS` are now exported for it). |

### 5.2 Left (not fixed), prioritised

| Pri | Item | Where it came from | State |
| --- | --- | --- | --- |
| H | Sandbox is a deny list: absent protected paths can be created, new `.git/` entries and `FRAPTO.md` are writable, submodule and worktree hook directories are not protected, hidden directories take writes into a throw-away tmpfs | T3-4 I1, M10; T16b | Documented. Needs an allow-list design or a larger protect set (`.git` except the object store; `.git/modules/*/hooks`). |
| H | `-p` and the TUI describe MCP servers started without a sandbox only by a warning; there is no way to say "never start a server unsandboxed" except `[mcp] require_sandbox` | T11a/T12a | Documented; consider making `require_sandbox` the default once the sandbox is verified on more systems. |
| H | Servers that ignore stdin EOF survive a SIGKILL of the CLI; a double-forked daemon survives `stop()` and a timeout; the mark can be removed (`env -i`, `unset`, `export`) | T2 review, T8-9 review, T12b review M2 | Documented. Idea from T8-9: a per-server mark in argv (like the sandbox's `/tmp/frapto-sbx-*`), a sweep at the next start, and a pid-namespace/cgroup for servers. |
| M | C10, C12, C19 mutation survivors of the T11b-12a review (the unjudged ones) | `task-11b12a-review.md` mutation table | Not judged. Each needs a reading of the mutant against the second layer of tests (T16a covered 16 of 19 e2e mutants; 3 survivors were covered by a second layer). |
| M | The registry reads a tool's description live (the `Tool` object is the registry's, a getter could change between calls) | T6-7 review M1; T11b-12a | The snapshot of `alwaysAsk` is taken at registration; the description is read live. Snapshot the whole definition at registration. |
| M | Unblock is not sticky: a blocked (rug-pulled) tool is blocked again on the next reconnect that sees the changed definition, and the person has no way to approve a new definition inside a session | T11b | By plan: a new session re-approves, with pins in memory only. Revisit with a persistent pin file. |
| M | Resume or `/trust` starts new pins, so a definition that changed between sessions is not seen as a change | T11b-12a review | Documented. A pin file in the data directory (mode 0600) would fix it. |
| M | The system prompt's "Tools available" list excludes MCP tools (the prompt is identical all session, so the model learns them from the tool definitions) | T12b | Documented. Consider a per-turn MCP list that costs no cache. |
| M | M4 (env entry cap): `[mcp.servers.*.env]` has no cap on the number of entries (each at most 4096 characters) | T3-4 review M4 | Cap the table at 64 entries. |
| M | `/mcp` refreshes on events only, not on a timer, so a server that dies silently shows `ready` until the next event | T12b-13 review | Documented. |
| M | SV1: the closed-session / `isDown` guard before `watch` in the app-server's MCP status is not pinned by a test (mutant survives) | T12b-13 review SV1 | Add a test that a closed session starts no watcher. |
| M | M4 (poll bound): `getJob` has no per-call bound tied to the time left, so two failing polls of 120 s can overrun `video_max_wait_ms` by minutes; a mutant "canceled keeps polling" survives | T14-15 review M4 | Documented. Bound each poll by `min(120 s, left)`; pin `canceled` as a stop. |
| M | M5 (stale temp): a `.frapto-<hex>.tmp` of up to 200 MiB stays in the output directory after SIGKILL or a crash; also `/tmp/frapto-sbx-*` | T14-15 review M5; T5ab review M6 | Documented. Sweep temp files older than a day at start. |
| M | M8: `image_max_cost_usd` greater than `session_max_cost_usd` is accepted and every call is then refused | T14-15 review M8 | Documented. Validate at load. |
| M | M9: the 120 s limit of the image POST is short for slow image models; a timeout there is a lost billed image | T14-15 review M9 | Documented. Consider 300 s for that call only. |
| M | The temporary file of a download is created with the process mode (the final file mode follows umask) | T14-15 review (tmp file mode) | Create with mode 0600 and set the final mode explicitly. |
| M | `closeAndWait` does not make `write()` refuse after stdin ended; `write()` after stdin end is not an error for the caller | T1-2 review / progress | Make `write()` after `end()` reject. |
| M | Taint fails closed: a rejected MCP call taints a resumed session, and a compacted clean session is tainted after a resume | T12b-13 review C1 | Documented (a safe over-approximation). Record the taint in the session file when it happens. |
| M | Under bubblewrap `SIGTERM` never reaches the inner command or server; a timeout is an immediate SIGKILL of the namespace | T5a, T5ab review M5, T8 | Documented. |
| M | `planSandbox` non-active reason mapping and equivalent mutants; macOS start-proof unverified | T5ab review M2 | Left. |
| M | Discovery survivors: `findSandboxTool` accepts a bwrap in `/usr/local/bin` or `/opt/homebrew/bin` when `/usr/bin` has none (user-writable on some setups) | T5ab review M9 | Documented. Pin the absolute path in the config. |
| M | `runProbe` timeout kills only the direct child (a grandchild survives) | T3-4 review M8 | Fixed in T5a for the sandbox self-test; the generic `runProbe` still kills only the direct child. |
| M | A hostile server can make a call wait until its timeout with an unusable line (too deep, bad UTF-8); id-less error responses are dropped; `initialize` is not retried | T8-9 report | Documented. |
| M | Secret fragments: a registered secret longer than ~1 KB straddling a cut can leave a fragment; the 8 KiB stderr ring cuts before redaction (fixed for diagnostics, check others) | T10-11a review M1, M2 | Documented. |
| L | `check-cli-bundle` exempts `/opt/homebrew/bin` with a pattern a little wider than that directory; `MAX_BUNDLE_SIZE` was raised to 2,000,000 (measured 1,965,829; the pin allows 3 %) | T5ab review M8, T15 | Accepted by the reviewer of T15. |
| L | `MAX_TIMER_MS` and `MAX_WARNING_CHARS` keep two local copies (`shell/exec.ts`, `appserver/hygiene.ts`) that are not equality-pinned | T1 report | Comments only. |
| L | ZWJ emoji lose their joins in MCP descriptions; there is no schema-keyword allow-list (bounded to 16 KiB per schema) | T7 review | Documented. |
| L | Real-process exit tests (T12b) are pinning tests, not RED-first | T12b report | Accepted. |
| L | Some agent-core and CLI fix tests of T14-15 were written after the code (mutation-checked) | T14-15 review | Accepted. |
| L | `runCommand.test.ts` flaked once under load; **no cause found** (30 of 30 later runs clean, 5x under 4 busy loops again in Task 17) | T11b, T11b-12a review | Open. If it fails again, record the load and the elapsed times; the best guess is the 1.5 s timeouts. |
| L | `relay-testkit` `test:real` "reaper removes what a SIGKILLed run left behind" depends on `TMPDIR` being `/tmp` | T11b-12a review | Environmental. |

## 6. Open Minors of the reviews

The minors of each review that were neither fixed in the fix rounds nor listed above are in the review files under
`.superpowers/sdd/2026-12-27-frapto-cli-phase-3b-2/` (`task-34-review.md`, `task-5ab-review.md`, `task-67-review.md`,
`task-89-review.md`, `task-1011a-review.md`, `task-11b12a-review.md`, `task-12b13-review.md`, `task-1415-review.md`).
Those files are not committed (the folder is not added to git); the table in 5.2 carries every one that mattered.
Not re-read one by one for this document: a minor that is in a review file and not in 5.2 should be judged when the
whole-branch review runs (it has: see 8).

## 7. Review Focus against the tests

The 14 items of the plan's Review Focus, with where each is tested. A file name here was checked to exist at the time of
writing (`ls`); that a test is green is the result of section 1, not of this table, and "not tested" is written where no
test exists.

| # | Review Focus | Tests |
| --- | --- | --- |
| 1 | Injection through tool descriptions and schemas | `packages/agent-core/src/mcp/definition.test.ts`, `definition.fuzz.test.ts`, `naming.test.ts` |
| 2 | Name collisions and spoofing | `naming.test.ts`, `manager.test.ts` (resolve over all servers), `compose.mcp.test.ts` (reserved names) |
| 3 | Definition swap (rug-pull) | `manager.reconnect.test.ts` (`a list_changed notification is ignored`), `manager.test.ts` |
| 4 | Hostile server output and behaviour | `client.hostile.test.ts`, `client.process.test.ts`, `peer.test.ts`, `output.test.ts`, `stdio.test.ts`; the endless-line case ends only by the call timeout (documented, not a defence) |
| 5 | Secrets to and from the server | `serverProcess.test.ts`, `manager.test.ts`, `mcp.e2e.test.ts` (needle scans) |
| 6 | A project that adds servers | `compose.mcp.test.ts` (`a repository with .mcp.json and .frapto/mcp.toml starts no process`), `config.project.test.ts` |
| 7 | Permission loopholes | `packages/agent-core/src/loop.alwaysask.test.ts` (`full-auto still asks, for every tool kind`), `engine` tests, `mcp.print.test.ts` |
| 8 | Orphans and zombies | `serverProcess.exit.test.ts`, `manager.stopsafety.test.ts`, `mcp.exit.test.ts`, `mcp-exit.e2e.test.ts`, `marker.test.ts`; SIGKILL of the CLI: documented, not defended |
| 9 | Sandbox lies and gaps | `sandbox.selftest.test.ts`, `sandbox.bwrap.test.ts`, `exec.sandbox.test.ts`, `sandbox.e2e.test.ts`; a profile with a hidden/protected path that does not exist: documented limit |
| 10 | Media paths, overwrite, huge files | `mediaCommon.test.ts`, `generateImage.test.ts`, `generateVideo.test.ts`, `media.test.ts` (relay-client), `media.e2e.test.ts` |
| 11 | Runaway and double cost | `generateImage.test.ts`, `generateVideo.test.ts`, `compose.media.test.ts`, `media.e2e.test.ts` |
| 12 | Taint with compaction, resume, undo | `apps/cli/src/compose.resume.taint.test.ts`; undo of a media file: `generateImage.test.ts` (checkpoint) |
| 13 | Honesty of app-server and TUI display | `apps/cli/src/appserver/status.test.ts`, `server.mcp.test.ts`, `server.mcp.compose.test.ts`, `apps/cli/src/tui/App.mcp.test.tsx`, `commands.mcp.test.ts`, `host-runtime.mcp.test.ts` |
| 14 | Carry-overs unchanged | `timeoutChain.test.ts` (inequalities), `marker.test.ts` (`never kills its own pid`), `pnpm gen:appserver:check` |

A table cell is a pointer, not a proof: where a row says "documented" the property is not provided.

## 8. Final whole-branch review (3b-2): what was fixed and what is left

Verdict of the review: done, no Critical. Fixed afterwards: the docs test pins are now one sentence each plus the example
defaults against `defaultConfig()` (the 18 surviving docs mutants are killed); the sandbox e2e prints `SANDBOX NOT
EXERCISED` when bubblewrap is unusable and fails with `FRAPTO_E2E_REQUIRE_BWRAP=1` (the tautology is gone); a checkout under
`/tmp` is refused by that e2e with a clear message; `FRAPTO_CHILD_MARK` is documented as the one `FRAPTO_*` a server or
command can see; `safeText` strips control characters and then redacts again; tests for the abort footer, a pre-existing
EMPTY output folder, `carriesToken` and the `getJob` result url.

Left:

| Item | Note |
| --- | --- |
| `FRAPTO_E2E_REQUIRE_BWRAP=1` is not set in `.github/workflows/cli.yml` | bubblewrap is not installed in that job; installing it and setting the variable is the next step. UNVERIFIED on GitHub. |
| e2e of an image call that taints the session, then `write_file` in auto-edit asks with "taint:", also after `session.resume` | not written (optional M2); the engine and resume paths have unit tests. |
| The new tests for the abort footer, the empty folder and `carriesToken` passed on first run (they close coverage gaps; not RED-first) | by design: the code was already right. |
