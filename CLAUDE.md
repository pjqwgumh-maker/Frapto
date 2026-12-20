# Frapto

Local AI ecosystem: Relay (Go API router with fallback), CLI agent (TS), two Tauri desktop apps.

- Design spec: `docs/superpowers/specs/2026-12-18-frapto-design.md`
- Current plan: `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui.md`
- License: Apache-2.0. Every Go file starts with `// SPDX-License-Identifier: Apache-2.0`.

## Commands (run in `relay/`)
- Test: `go test -race ./...`
- E2E: `go test -tags e2e ./test/e2e/`
- Perf (spec §12): `go test -tags perf -count=1 -v ./test/perf/` (see `docs/perf.md`)
- Lint: `go vet ./... && golangci-lint run`
- Regenerate config schema: `go run ./internal/config/cmd/genschema > ../spec/config.schema.json`

## Rules
- Test-first for every behavior. Follow plan names/signatures exactly.
- Never log, print or commit secret values. Config accepts only `keychain:`, `env:`, `file:` refs.
- Develop on branch `claude/eloquent-curie-q44wwx`.

## Subagents (`.claude/agents/`)
Per task: `go-implementer` → `spec-reviewer` + `test-reviewer` (+ `security-reviewer` for secrets/server/discovery/cli, `api-compat-reviewer` for server/adapters). Before merge: `go-code-reviewer` + `security-reviewer` on the whole branch. Docs: `docs-writer`.
