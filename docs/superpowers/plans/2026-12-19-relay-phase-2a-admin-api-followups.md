# Relay Phase 2a-1 (Admin API) follow-ups and accepted trade-offs

Phase 2a-1 is implemented: `/config` (ETag / If-Match, validate, diff), providers, keys, routes, deep health, the `/events` WebSocket, CORS for Tauri origins, the OpenAPI contract with contract tests, `docs/admin-api.md`, and the Admin-API-only end-to-end flow (`TestE2EAdminOnlyFlow`). Automated checks: gofmt, go vet, golangci-lint (0 issues), `go test -race ./...`, the e2e suite (including `TestE2EAdminDocsCurlFlow`, which runs the bash blocks of `docs/admin-api.md`), and the perf harness (no chat-path regression, see `docs/perf.md`).

What is **not** done is everything that needs a real keychain, a real provider, a browser or a person. Nothing below blocks Phase 2a-2 (the Tauri shell).

## 1. Manual acceptance (needs a real OS, real keys, a browser)

Fill the result column when you run an item. Leave blank until then.

| #   | Check                                                                                                                                                                                                                                                                                                                                                                                              | Result |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Real OS keychain (macOS Keychain / Windows Credential Manager / Linux Secret Service): `POST /keys`, `GET /keys` shows `backend:"keychain"` and a last-4 mask, `POST /providers/{id}:test` against a real provider (e.g. Groq) is OK. With a locked keychain the call ends in `504 keychain_timeout` and the Relay stays responsive. On Linux without Secret Service `backend:"file"` is reported. |        |
| 2   | grep `relay.log`, `relay.db`, `config.toml`, `config.toml.bak`, every Admin API response and every WebSocket frame for the real key value (only `secrets.toml` may contain it).                                                                                                                                                                                                                    |        |
| 3   | In browser dev tools, from a page at an origin added to `allowed_origins` (for example `http://localhost:1420`): `fetch` with PUT + `If-Match` (preflight passes) and `new WebSocket(url, ["frapto.v1","frapto.token.<token>"])` work; a page at a non-allowed origin fails. Same from the Tauri WebView (`tauri://localhost`, `http://tauri.localhost`).                                          |        |
| 4   | Hand edit vs API: a PUT right after saving `config.toml` in an editor is `412`. A JSON PUT on a commented config drops the comments and leaves the original in `config.toml.bak`; an `application/toml` PUT keeps them.                                                                                                                                                                            |        |
| 5   | WebSocket held open for more than an hour does not drop (ping). `token rotate` closes it and a reconnect with the new token works. A client whose network is stopped is cut off (1013) and Relay latency does not change.                                                                                                                                                                          |        |
| 6   | A disabled key is never used: disable, trigger a fallback, read `attempts` in `/logs/{id}`; restart the Relay and it is still disabled.                                                                                                                                                                                                                                                            |        |
| 7   | Someone who did not write `docs/admin-api.md` reproduces the GUI-equivalent flow from the document alone in a terminal; note where they got stuck.                                                                                                                                                                                                                                                 |        |

## 2. Accepted trade-offs (planning-time decisions, kept)

- **No comment-preserving TOML writer.** A JSON write re-encodes the file and loses comments and key order (a `.bak` of the previous version is kept; no-op writes do not write; `PUT` with `application/toml` stores the bytes as sent). The CLI's own edits also rewrite the file (it prints a warning when comments exist).
- **`.bak` is one generation** and is overwritten by every write (carried over from 1b).
- **Key id is the hash of the reference**, so `env:` and `file:` keys can be tested, enabled and disabled too; only Relay-stored `keychain:` keys can be deleted.
- **Only `disabled` is persisted** (`key_state`). Cooling / invalid stay in memory and clear on restart (narrower than spec §4.7, deliberately).
- **Events come from a one-second diff**, not hooks in the request path: up to 1 s late, short flickers can be missed, a key shared by two providers gives two events, a transition of a key/target added by a reload and tripped within one tick is baselined silently (reload now pokes the monitor), `:enable` can emit one transient state if the periodic tick lands between the flag and the reset.
- **Scopes are only a plug-in point.** The Relay token holds every scope; client keys (`frk_`) do not exist yet and `/v1/*` does not enforce `chat` / `tools` scopes.
- **The CLI still edits the file directly** (the running Relay picks it up through fsnotify); spec §4.5's "through the Admin API while running" is not done.
- **Not in this phase:** Tauri shell and React UI, TypeScript type generation and CI check, an AI-assistant context endpoint (the GUI assembles it from `/config?view=assistant`, `/keys` without `masked`, `/models`, `/logs`), multi-generation config history, replay of missed events.
- Accepted review findings (see `docs/admin-api.md`, "Known limits"): TOCTOU between `in_use` checks and a concurrent provider/key create; a timed-out `POST /keys` can complete in the background; a free-text secret (for example in `server.listen`) can be echoed because the scrubber only catches credential-shaped text; running jobs keep polling with a disabled key; WAL `synchronous=NORMAL` can lose the last write on power loss; hijacked WebSocket handler goroutines are not awaited at shutdown; contract live tests do not exercise 429 / 504 / 409 locked / 503 too_many_subscribers or the job 200/404/500 shapes, and do not compare path parameter names with the handlers.
- Perf: Phase 2a-1 adds ~0.8 MB to the binary and ~1 MB idle RSS; the 100-stream RSS had one high run (41.2 MB) that was not separated from noise. Gates all hold.

## 3. Deferred work

- Carried over from the final review (not fixed in this phase): `writeFileAtomic` is duplicated between `config` and `secrets` (and has no directory fsync in the secrets copy); slow request bodies have no read timeout beyond the server's defaults; the Tracker keeps state for removed keys until restart (bounded by churn); a reload resets every `invalid` mark; `PUT /config` can change `server.listen` / `allowed_*` (applies at restart; lint warns).
- Switch the CLI to the Admin API when a Relay is running; remove the direct file edit path then.
- Multi-generation `.bak` / config history.
- Comment-preserving writes (a TOML AST library) if losing comments proves a real complaint.
- Client keys, `chat` / `tools` scopes on `/v1/*`.
- Event replay (`Last-Event-ID` like), and persisted cooling state if restarts after rate limits turn out to matter.
- Contract tests for the error statuses and param names listed above.

## 4. Phase 2a-2 carry-over

- The Tauri shell and React UI follow `docs/superpowers/specs/2026-12-19-relay-desktop-ui-design.md` and the `frontend-design` workflow.
- The GUI must send `If-Match` on every `PUT /config`, use the default `GET /config` view only for round-tripping and never forward it (or `masked`, or provider test responses) to the assistant; reconnect the WebSocket with the subprotocol (never the URL) and re-read REST state after a reconnect or a 1013 close.
