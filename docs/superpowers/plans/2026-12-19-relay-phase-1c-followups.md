# Relay Phase 1c follow-ups and accepted trade-offs

Phase 1c (tool APIs) is implemented and pushed; Tasks 1-11 each passed review,
plus a whole-branch review and a final fix wave. Automated checks: gofmt, go vet,
golangci-lint (0 issues), `go test -race ./...`, and the e2e suite (including
`TestE2EDocsCurlFlow`, which runs the bash blocks of `docs/tools.md`).

What is **not** done is everything that needs real provider keys or a person.
Nothing below blocks starting Phase 2.

## 1. Manual acceptance (needs real keys; fixtures are unverified)

The plan's checklist ("手動受け入れチェックリスト", end of
`2026-12-19-relay-phase-1c.md`) still applies in full. Items found while
implementing, to check at the same time:

**Search (Tavily / Brave / Serper)**

- Brave bad token: 401 or 422 `SUBSCRIPTION_TOKEN_INVALID`? 422 currently maps
  to `bad_request`, not `auth`.
- 403 maps to `auth` and invalidates the key: confirm no provider uses 403 for
  plan or IP restrictions.
- Quota vs rate-limit 429 bodies per provider (ambiguous bodies default to
  `rate_limited`, so a wrong guess is safe but may retry too eagerly).

**Images (OpenAI / BFL / Stability / Imagen)**

- Request shapes: OpenAI `quality` values per model and `response_format`
  handling for gpt-image-1; BFL body and `x-key` on submit and poll; Stability
  multipart fields; Imagen `sampleCount` limit.
- Moderation strings: OpenAI `content_policy_violation` / `moderation_blocked`;
  Stability 403 `content_moderation` and `Finish-Reason`; BFL statuses
  (`Content Moderated`, `Request Moderated`, `Task not found`, `Error`); Imagen
  empty `predictions`. The Imagen "Responsible AI" 400 message match was
  dropped (no structured field known), so such a 400 is `bad_request`.
- Size tables (OpenAI 3, BFL 9, Stability 9 ratios, Imagen 5 ratios).
- **BFL host list**: submit host, `polling_url` host, and the result
  (`sample`) URL host must all be under `bfl.ai` (https, 443, no redirects).
  If the real delivery host is elsewhere, downloads fail by design; widen the
  single `strictPolicy` function in the bfl adapter after checking.
- Stability core / ultra have no catalog price (excluded when a cost cap is set).
- Whether `billing_hard_limit_reached` arrives as 400 (mapped to quota).

**Video (Luma / Veo)**

- Luma: request body, default model and durations, poll `state` names,
  `failure_reason`, asset URL host, moderation shape (a moderated Luma job is
  currently class `server`), 403 with a credits message (maps to `auth`).
- Veo: `predictLongRunning` body and durations (4/6/8 assumed), operation
  `name` shape, `generatedSamples[].video.uri` host (must be
  `generativelanguage.googleapis.com`) and whether the download redirects to
  another host (redirects are refused, so that would fail), safety-block fields
  (`raiMediaFilteredCount`, top-level `blockReason` is not matched), per-day
  quota naming.
- Restart a Relay mid-job: the job must finish without a second upstream
  generation (check each provider's console).

**Cross-cutting**

- `max_cost_usd_per_job` below the real price returns 402 and leaves nothing in
  the provider console.
- `usage` totals vs provider billing (catalog price sanity; prices carry an
  `as_of` date and a 1.25 safety margin).
- grep `relay.log`, `relay.db` and all responses for key values and signed URLs.
- Provider terms of service allow local relaying (spec §15, §16).

## 2. Accepted trade-offs (documented in `docs/tools.md`)

- Video submit falls back only when non-acceptance is certain (HTTP status,
  dial error, cost exclusion). A 408/504 from a gateway in front of a provider
  may follow an accepted job, so a fallback can double-bill. Uncertain
  failures (timeout after the request was sent) stop instead of falling back.
- Image calls that run as several billed requests (OpenAI n>4, BFL and
  Stability n>1) can fail part-way: earlier calls may be billed but are not
  counted in usage or budgets.
- Unpriced search/image requests with no caps record cost 0.
- Video cost is attributed to the submit day (UTC).
- A submit rejected before reaching a provider leaves a `failed` job row for
  7 days (cost-refused submits too; the CLI avoids this by estimating first).
- `frapto.adjusted.duration_sec` is not disclosed for video; durations are
  silently clamped (Luma max 9 s, Veo max 8 s).
- No DNS-level private-IP blocking for allowlisted hosts (breaks in proxy
  environments).
- A Veo gateway `base_url` refuses downloads by design (the key would go to
  Google); a BFL gateway `base_url` is rejected by the host allowlist.
- `max_daily_usd` on a **chat** route target is accepted but not enforced;
  `doctor` warns. Direct `provider/model` tool requests inherit the cap of a
  route target with the same provider and model.
- Perf: the 100-concurrent burst row stays informational on shared hosts; the
  Phase 1c A/B in `docs/perf.md` shows no regression on the chat path.

## 3. Deferred work

- Runway and Kling video adapters (spec §5.9 mentions them; Phase 1c built
  Luma and Veo only).
- Partial-cost accounting for multi-call images (typed error with billed
  count, or a partial-commit path on `Reservation`).
- Video: return the effective duration through `frapto.adjusted`; a
  total media disk quota; request-size limits beyond the 256 KiB body cap.
- Dead code from fix rounds: `cost.EstimateImage`, `cost.EstimateVideoSeconds`,
  `catalog.ToolsAsOf` (not yet exposed to users in `videos:estimate` / CLI),
  `media.Store.Dir()` (tests only).
- `jobs.Manager.Start`: if resume fails it leaves `started=true`; harmless
  because serve aborts on that error.
- `videoutil`: dedupe `base` / `badRequest` / `apiRequest` between luma and veo.
- CLI: `waitJob` retries 401/404 five times; Ctrl-C during `--wait` leaves the
  job running on the Relay (by design, the job id is printed first).

## 4. Phase 2 carry-over

- `/admin/v1/events` WebSocket for `job.updated`: wire `Options.OnUpdate`
  (serve passes nil today). Convert `store.JobRecord` with `jobJSON` (no
  upstream id or URL), use a non-blocking consumer (buffered, coalesce per
  job), and compare `updated_at` because events can arrive out of order.
- Relay Desktop UI must follow the `frontend-design` workflow (design plan
  first, reviewed for uniqueness, then build); UI should be elaborate.
