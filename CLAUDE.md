# Frapto

Local AI ecosystem: Relay (Go API router with fallback), CLI agent (TS), two Tauri desktop apps.

- Design spec: `docs/superpowers/specs/2026-12-18-frapto-design.md`
- Current plan: `docs/superpowers/plans/2026-12-27-frapto-cli-phase-3b-2.md` (Phase 3b-2: MCP client, optional shell sandbox, generated image and video). Status: all 17 tasks implemented and reviewed with fixes; the whole-branch review is done (no Critical; its Important findings were fixed in the final-review commits); the manual acceptance has NOT been done; follow-ups, the automatic verification record, the UNVERIFIED list and the (empty) manual acceptance list are in `docs/superpowers/plans/2026-12-27-frapto-cli-phase-3b-2-followups.md`. Previous: `docs/superpowers/plans/2026-12-26-frapto-cli-phase-3b-1.md` (Phase 3b-1: `frapto app-server` and context compaction; follow-ups in `docs/superpowers/plans/2026-12-26-frapto-cli-phase-3b-1-followups.md`), `docs/superpowers/plans/2026-12-25-frapto-cli-phase-3a.md` (Phase 3a, CLI agent; its follow-ups are in `...-phase-3a-followups.md`). Protocol contract: `spec/app-server.protocol.md`. Phase 2a-2 (Relay Desktop web UI): `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui.md`, its Tauri shell is UNVERIFIED; followups: `...-desktop-ui-followups.md`; how to run it: `docs/relay-desktop.md`. How to use the CLI (and what its security model does not cover): `docs/cli.md`.
- Frapto Desktop (Phase 4a, chat screen only; `apps/desktop`): `docs/desktop.md` (run, security model, local SQLite store which is UNENCRYPTED, delete controls, verified vs not verified), plan `docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a.md`, open items `docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a-followups.md`, manual acceptance list `docs/desktop-acceptance.md`. The Tauri shell has never been run; do not call anything in it verified.
- License: Apache-2.0. Every Go file starts with `// SPDX-License-Identifier: Apache-2.0`.

## Commands (run in `relay/`)
- Test: `go test -race ./...`
- E2E: `go test -tags e2e ./test/e2e/`
- Perf (spec §12): `go test -tags perf -count=1 -v ./test/perf/` (see `docs/perf.md`)
- Lint: `go vet ./... && golangci-lint run`
- Regenerate config schema: `go run ./internal/config/cmd/genschema > ../spec/config.schema.json`

## Commands (JS, run at the repo root; Node 22, pnpm 10)
- Install: `pnpm install --frozen-lockfile`
- Lint / typecheck / test: `pnpm lint`, `pnpm -r typecheck`, `pnpm -r test`, `pnpm test:scripts`
- Regenerate Admin API types: `pnpm gen:api` (CI fails on a diff)
- App-server schema: `pnpm gen:appserver` writes `spec/app-server.schema.json`; `pnpm gen:appserver:check` (CI) fails when it is stale, missing or not committed. Run the protocol docs test with `pnpm --filter @frapto/app-server-protocol test docs`.
- Build / NOTICE check: `pnpm --filter relay-desktop build && pnpm check:notice`
- CLI: `pnpm build:cli` (bundle), `pnpm check:cli-bundle`, `pnpm licenses:cli:check`, `pnpm e2e:cli` (real relay + Go toolchain; includes the eval harness tests), `pnpm --filter frapto eval --scripted`. Unit tests of `apps/cli` stay Go-free. The docs test `apps/cli/src/docs.mcp.test.ts` pins phrases (one sentence each) of `docs/cli.md`, the example defaults of `cli.toml`, and its key set against `config.ts`; it does not prove the prose is true.
- Layout: `packages/api-client`, `packages/ui`, `apps/relay-desktop`, `apps/cli` (Frapto CLI), `packages/agent-core`, `packages/relay-client`, `packages/relay-testkit`, `packages/app-server-protocol` (JSON-RPC framing, schema DSL, method/notification definitions), `packages/app-server-client` (TypeScript client of `frapto app-server`; also `sweepOrphans`); `packages/agent-core/src/mcp` (MCP client) and `src/shell/sandbox.ts` (shell sandbox); `packages/relay-client/src/media.ts` (image/video client); `apps/cli/src/appserver` is the server. Every JS/TS/CSS/Rust file starts with the SPDX header.

## Rules
- Test-first for every behavior. Follow plan names/signatures exactly.
- Never log, print or commit secret values. Config accepts only `keychain:`, `env:`, `file:` refs.
- Develop on branch `claude/eloquent-curie-q44wwx`.

## Subagents (`.claude/agents/`)
Per task: `go-implementer` → `spec-reviewer` + `test-reviewer` (+ `security-reviewer` for secrets/server/discovery/cli, `api-compat-reviewer` for server/adapters). Before merge: `go-code-reviewer` + `security-reviewer` on the whole branch. Docs: `docs-writer`.
