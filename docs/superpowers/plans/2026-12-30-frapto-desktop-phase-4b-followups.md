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
