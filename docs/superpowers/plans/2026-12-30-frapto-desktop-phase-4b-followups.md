# Frapto Desktop Phase 4b: follow-ups


## Review R2 (T8-T11) fix round: consciously left

- M-1 approval controller `ended` keeps 512 ids; the 513th settled id is forgotten. It still waits for a person (no automatic yes). Remember ids per session or check monotonically in T16.
- M-2 `decide(id, d, sessionId?)`: the session is optional. T16 must always pass it (make it required then).
- M-3 `PendingApproval.req` is the peer's live object. Freeze or copy it in `onApprovalRequest` (not done: the fuzz tests pass non-cloneable values).
- M-7 `coding.risk.medium_note` ("may change files") is shown for a read-only tool raised only by hazards. Conservative, slightly off; word it by reason in T16 if wanted.
- M-8 session.ts `closed` handler builds `seq:1` for `session.closed`. Harmless (the reducer ignores `seq`).
- T16 must call `approvals.rejectAll('unmounted')` on unmount and on session switch (session.ts only relies on client aborts).
- I-3 decision: a `seq_gap` does NOT close the session (the real client reports one gap for every notification name it skips, e.g. a reserved `tool.output.delta`, so closing would close healthy sessions). D16 is followed in the part that matters: the turn that lost frames ends `unknown` (`outcomeUnknown:true`), never `complete`. A benign gap therefore shows "unknown" for that turn. If the client later stops reporting a gap for skipped names, make a real gap close the session as D16 says.
- Mutation survivors that are redundant defence (not bugs, no test added): session.ts `send` `lock !== null` check (phase `active` also refuses), `release` unconditional, `follow` without `stillHere()` (the reducer matches `sendId`/`sessionId`); risk.ts `!tool.startsWith('mcp__')` (equivalent: no `mcp__` key in the table).
- hidden.ts now flags every variation selector, so an emoji with U+FE0F is shown with a visible code and raises the risk by a step and withdraws "always". Accepted (conservative).

## Review R1 (T1-T7) fix round: what was fixed, what is consciously left

Fixed in the Rust host (each with a test and a mutant that fails it): I-1 (wording: the child CAN read `relay.json`; docs/desktop.md and the code comments say so), I-2 (`session.undo` refuses `force:true` and any `restoreOutsidePaths`; every `confirmPaths` entry must stay inside a picked folder, no `..`, no symlink out; every method has a param allow list, unknown params are refused), I-3 (the exit stop has one 12 s budget that includes the wait for a running stop, the sweep and the bookkeeping; the ordinary stop's worst case is pinned at 21.5 s), I-4 (the sweep reads the table again after a 1.5 s grace: `swept` now means signalled and gone; it runs after any end of the child, not only SIGKILL; an environment over 1 MiB is `skipped` and makes the answer `incomplete`), M-1 (`session.start`/`resume` re-check that the admitted folder is still its own canonical path), M-3 (Windows: names that differ only in case are one variable), M-4 (a proxy address with `user:pass@` is not passed on), M-5 (the child's working directory is the CLI's folder).

Left on purpose:

- **The page-side undo buttons that the guard now refuses (T-undo UI, `apps/desktop/src/coding/undoModel.ts`).** `forceRequest` sends `{force:true}` and `outsideRequest` sends `{restoreOutsidePaths:[path]}`; the Rust guard refuses both (`refused`), so "overwrite a changed file" and "restore a file outside the folder" cannot work in 4b. `undoFailureOf` shows that as a refusal. Either remove the two buttons or let the command layer accept them only with a confirmation the host itself recorded (a native dialog through `tauri-plugin-dialog`, not a page flag). Decide before T16. [ ]
- **`apps/desktop/src/coding/tauriTransport.ts` header**: "the child gets no credential from the page" is true; it is not true that no token can reach the child (it reads `relay.json`). Reword when the coding files are next touched (this round did not edit `src/coding/**`). [ ]
- **The CLI's own guard for `relay.json`.** `packages/agent-core/src/permissions/destructive.ts` makes a command that names `relay.json` or `FRAPTO_HOME` ask first, and the shell sandbox hides dot-directories when it is active. Not checked here with a real child: what happens when the sandbox is `unavailable`/`off` (the plan's Hygiene line says the protocol reports that). The screen should say when the sandbox is not active. [ ]
- **A proxy that needs a login.** A proxy address with credentials in it is dropped, so the child calls the relay (on loopback, `NO_PROXY`) but not a provider through that proxy. Companies with an authenticated proxy need a better way (the child reads `cli.toml`, or a proxy without a login). [ ]
- **Sensitive subfolders are accepted as workspaces (M-2)**: `~/.ssh`, `~/.gnupg`, `~/.aws`, another user's home, `/var/lib/...`. The person picked them; a confirm or a deny list for credential folders is cheap and not done.
- **Node probe then spawn (M-6)**: the node path is probed and then run by absolute path; a binary replaced between the two is run. Inherent; an absolute path was used.
- **PID reuse in the sweep** between the second `environ` read and `kill` (mutant M7 survives): cannot be closed from user space; the window is microseconds, same uid, same mark.
- **The sweep signals with SIGTERM only.** A carrier that ignores it is reported as `incomplete` (listed in `remaining`), not killed. A second, SIGKILL, step is a decision for the person, not done automatically (it could end a command the person still wants).
- **The exit stop can give up** (`exited:false` / `incomplete`) when the budget runs out; the child is then ended by its `--parent-pid` watcher. Not observed with a real Exit hook (UNVERIFIED: needs a window).
- **`session.undo` path check on Windows**: relative paths are checked with `std::path` components (backslash and drive letters); not run on Windows.

