# Relay Phase 1a — rulings and deferred items

Decisions made during implementation and minor findings deferred to Phase 1b. Source: implementation ledger.

## Rulings

- Ruling: none needed — scan clean.
- Ruling: fast route with 3 targets in testdata is correct — spec §4.5 example has 3 targets — none.
- Task 5: Ruling: controller clarification "fallback on any Set error" contradicted spec §4.6 — fallback only when keychain unavailable — cost if wrong: users on locked keychains get an error instead of silent plaintext.
- Task 6: Ruling: registry wiring moves to new package adapters/builtin.NewRegistry(p) (chat.NewRegistry() empty + Register) — avoids init()-global + import cycle — cost if wrong: one extra package. Task 8 must register fake in builtin; Tasks 9/11 call builtin.NewRegistry.
- Task 6: Ruling: stream chunks also get model rewritten to client-requested model in adapter.
- Task 7: Ruling: invalid-key reset on config reload — Task 11 adds `func (t *Tracker) ResetInvalid()` and serve's onReload calls SetPolicy+ResetInvalid — carry into Task 11 dispatch.
- Task 8: Ruling: accept implementer calls — drop:0 = EOF before first chunk; keyless KeyID "<pid>/"; deadline → AllFailedError(Last=timeout); !fallback only on direct models — consistent with spec §5.2/§5.5 — cost if wrong: small rework.
- Task 10: Ruling: pin gofrs/flock v0.12.1 to keep Go 1.24 floor — fine.
- Task 10: Ruling: corrupt relay.json must read as ErrNotRunning (serve overwrites) — carried into Task 11.
- Final: fix wave 1 (4 addressed; commits 26c5fd0..92d7a85). Parked: non-stream path may expose transportError text — Ruling: 503 lists only target/class, 400 forwards only status-bearing upstream messages; revisit in 1b.

## Deferred minors

- Deferred minors (final wave): go.mod `go 1.24.7` vs CI "1.24" → use go-version-file; CI push trigger dup; pin golangci-lint version.
- Deferred minors: TestEnsure should assert dirs exist + 0700.
- Deferred minors: schema keys description truncated by comma; Headers may hold plaintext secrets (decide: allow secret refs in header values, 1b); map-iteration error order nondeterministic; defaults/aliases category cross-check.
- Deferred minors: watch test sleep-before-register flake risk (add ready hook); ignore Chmod-only events; recovery/debounce tests; doc onReload nil.
- Task 5: minor (deferred): 9-char mask exposes 8 chars; no fsync before rename; warn-once not tested.
- Task 6: minor (deferred): Chat re-marshals map (key order); >32MiB body message misleading; 408 classed bad_request; UpstreamError.Message may echo prompt text — log class/status only.
- Task 6: minor (deferred): 429 with stalled error body becomes ClassTimeout, loses Retry-After.
- Task 7: minor (deferred): tests for expiry-keeps-count, success-keeps-invalid, nil err, boundary; `max` shadowing; CooldownMax 0 overflow guard.
- Task 8: minor (deferred): deadline expiry still ReportFailure on key; key-resolve/adapter-missing continues leave AllFailedError with 0 attempts (server must handle Last==nil); test gaps (auth next-key, cooling keys tried).
- Task 9: minor (deferred): Bearer scheme case-insensitive; allowed_hosts without port; check ctx before AllFailed for 499; trailing JSON; health Host-check test; OPTIONS test.
- Task 10: minor (deferred): Listen 4141 dispatch untested; pid 999999 flaky; one-env-var case; fsync; Windows exit-code check.
- Task 11: minor (deferred): adapter timeouts don't hot-reload (document "restart needed" in quickstart); chat client no connect timeout; dropped SSE parse errors; chat --json help text.

## Not done

- Plan Task 12 Step 4 (manual acceptance with real Groq/Gemini keys) was not run: no keys in the build environment.

## Resolved in Phase 1b (Task 11)

- [x] Bearer scheme case-insensitive (RFC 7235) — one shared check for requireToken, deep health and /v1/messages.
- [x] allowed_hosts entry without a port matches that host on any port.
- [x] Stream 429 with a stalled error body keeps status 429 and Retry-After.
- [x] Request deadline expiry is not reported as a key (or breaker) failure.
- [x] Key-resolve failure and missing adapter are recorded as attempts (`key_unavailable`, `no_adapter`); AllFailedError always has Last.
- [x] config.Validate error order is deterministic (no map iteration; header names sorted).
- [x] Schema `keys` description no longer cut at a comma.
- [x] Provider.Headers values may be keychain:/env:/file: references (resolved per request by the router); plaintext Authorization / x-api-key / x-goog-api-key is a validation error.
- [x] Watch tests wait for a ready hook instead of sleeping.
- [x] openai-compat transportError message is generic (no upstream URL).
      Still open from the lists above: everything not marked here.
