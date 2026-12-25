# Frapto

Local AI ecosystem: Relay (Go API router with fallback), CLI agent (TS), two Tauri desktop apps.

- Design spec: `docs/superpowers/specs/2026-12-18-frapto-design.md`
- Current plan: `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui.md` (Phase 2a-2, Relay Desktop web UI). Status: all 16 tasks written; the page is verified against the real relay (Vitest, Playwright, axe, keyboard flow). The Tauri shell (`apps/relay-desktop/src-tauri`) is UNVERIFIED: it has never been built or run here, CI and the manual checklist decide. Open items, relay followups and the acceptance checklist: `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui-followups.md`. How to run it: `docs/relay-desktop.md`.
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
- Layout: `packages/api-client`, `packages/ui`, `apps/relay-desktop`. Every JS/TS/CSS/Rust file starts with the SPDX header.

## Rules
- Test-first for every behavior. Follow plan names/signatures exactly.
- Never log, print or commit secret values. Config accepts only `keychain:`, `env:`, `file:` refs.
- Develop on branch `claude/eloquent-curie-q44wwx`.

## Subagents (`.claude/agents/`)
Per task: `go-implementer` → `spec-reviewer` + `test-reviewer` (+ `security-reviewer` for secrets/server/discovery/cli, `api-compat-reviewer` for server/adapters). Before merge: `go-code-reviewer` + `security-reviewer` on the whole branch. Docs: `docs-writer`.
