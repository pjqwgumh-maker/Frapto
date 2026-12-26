# Frapto

Local AI ecosystem: Relay (Go API router with fallback), CLI agent (TS), two Tauri desktop apps.

- Design spec: `docs/superpowers/specs/2026-12-18-frapto-design.md`
- Current plan: `docs/superpowers/plans/2026-12-25-frapto-cli-phase-3a.md` (Phase 3a, Frapto CLI agent in TypeScript). Status: all 18 tasks implemented and the whole-branch review (security + correctness) done with its fixes; the manual acceptance (real terminals, real providers, other OSes) has NOT been done. Open items, Relay findings, UNVERIFIED list and the acceptance checklist: `docs/superpowers/plans/2026-12-25-frapto-cli-phase-3a-followups.md`. How to use the CLI (and what its security model does not cover): `docs/cli.md`. Previous phase 2a-2 (Relay Desktop web UI): `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui.md`, its Tauri shell is UNVERIFIED; open items, relay followups and the acceptance checklist: `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui-followups.md`. How to run the desktop UI: `docs/relay-desktop.md`.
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
- Build / NOTICE check: `pnpm --filter relay-desktop build && pnpm check:notice`
- CLI: `pnpm build:cli` (bundle), `pnpm check:cli-bundle`, `pnpm licenses:cli:check`, `pnpm e2e:cli` (real relay + Go toolchain; includes the eval harness tests), `pnpm --filter frapto eval --scripted`. Unit tests of `apps/cli` stay Go-free.
- Layout: `packages/api-client`, `packages/ui`, `apps/relay-desktop`, `apps/cli` (Frapto CLI), `packages/agent-core`, `packages/relay-client`, `packages/relay-testkit`. Every JS/TS/CSS/Rust file starts with the SPDX header.

## Rules
- Test-first for every behavior. Follow plan names/signatures exactly.
- Never log, print or commit secret values. Config accepts only `keychain:`, `env:`, `file:` refs.
- Develop on branch `claude/eloquent-curie-q44wwx`.

## Subagents (`.claude/agents/`)
Per task: `go-implementer` → `spec-reviewer` + `test-reviewer` (+ `security-reviewer` for secrets/server/discovery/cli, `api-compat-reviewer` for server/adapters). Before merge: `go-code-reviewer` + `security-reviewer` on the whole branch. Docs: `docs-writer`.
