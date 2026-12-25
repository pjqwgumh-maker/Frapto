# Relay Desktop (web UI)

Work in progress (Phase 2a-2). This page grows with the plan's tasks; it currently records decisions that code comments alone would lose.

## Content-Security-Policy

The single source is `apps/relay-desktop/csp.ts`. `vite preview` (the E2E suite) serves it as a header, and `src-tauri/tauri.conf.json` `app.security.csp` must be identical (`src/csp.test.ts` fails otherwise).

```
default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:;
connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*;
base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
```

Decision (dev server only): `vite dev` injects a `<style>` per stylesheet for hot reload and an inline script for React Fast Refresh. Both are refused by the strict policy, so the dev server alone sends `devCsp`, which adds `'unsafe-inline'` to `script-src` and `style-src` and changes nothing else (`csp.test.ts` checks that exactly those two directives differ). Built output, `vite preview`, E2E and the Tauri app use the strict policy. The app itself never sets an inline `style` attribute or injects a `<style>`; tests that need a style use CSSOM (`el.style.x = ...`).

Decision (settings editor): the strict policy is kept as it is; `style-src-elem` is not relaxed. CodeMirror normally adds its styles in a `<style>` element, which `style-src 'self'` refuses. `style-mod` (CodeMirror's style library) uses constructable stylesheets (`adoptedStyleSheets`) instead when its root is a shadow root, and those are not subject to `style-src-elem`. So `features/config/Editor.tsx` mounts the editor inside an open shadow root on its host `div`, and the theme (`cmTheme.ts`) takes its colours from the CSS variables, which inherit into the shadow tree. The Playwright test `config.spec.ts` records `securitypolicyviolation` events while the editor is shown, typed into (Enter, Backspace, undo) and pasted into, and expects none. Text entered through the browser's own editing code (for example CDP `Input.insertText`) can make Chrome write `style` attributes; CodeMirror handles keys and paste itself, so real use does not. Where `adoptedStyleSheets` is missing the editor falls back to the plain document root and would then need `style-src-elem 'unsafe-inline'`; no supported webview lacks it.

Gap to raise with the relay (not changed in this phase): `relay/internal/server/middleware.go` lists `ETag, Location` and the `X-Frapto-*` request headers in `Access-Control-Expose-Headers`, but not `X-Frapto-Warning`, which `GET /config` (TOML) sends when the file holds credential literals. A browser (web mode, and the Tauri webview on its own origin) therefore cannot read it, so the settings screen does not rely on it: it also scans the TOML text in memory for credential-looking literals (`features/config/literals.ts`; it never logs or stores the text) and shows the warning from either. The E2E mock exposes only what the real relay exposes. When the relay adds `X-Frapto-Warning` to that list the header will be used as well, with no change here.

## Connection

- Web mode (development and E2E): the person enters a loopback address and the token. They are held in memory only and never reach the URL, storage or the console.
- The only thing written to `localStorage` is `frapto.ui` = `{lang, theme}`.

## Tauri shell

> **UNVERIFIED: not built or run in the authoring environment.** The authoring
> environment has no WebKit/GTK, so `src-tauri/` was written without being built
> or run. CI (`desktop.yml`, job `tauri`, Linux / macOS / Windows) is the first
> verification. What was checked here, and what was not, is listed at the end.

### Layout

- `src-tauri/relay-link/`: plain Rust, no Tauri. Discovery file parsing, loopback check, run-dir per OS, attach decision, ownership, quit plan, health probe. **Tested** with `cargo test -p relay-link` (28 unit tests + one test against the real `frapto-relay` binary when `FRAPTO_RELAY_BIN` is set).
- `src-tauri/src/lib.rs`: window, tray, sidecar process plumbing and command glue. The decisions (quit handshake `QuitFlow`, attach/spawn `connect_step`, env filter, discovery) are in `relay-link` and tested; the plumbing is not.
- `src-tauri/build.rs` declares the page-callable commands; `capabilities/default.json` grants exactly those plus `core:event:allow-listen` / `allow-unlisten` (the page only listens for the quit request).
- `scripts/prepare-sidecar.mjs` builds the relay into `src-tauri/binaries/frapto-relay-<host triple>[.exe]` (git-ignored).

### Connecting: attached or owned

`relay_connection()` tries, in order:

1. `FRAPTO_RELAY_URL` + `FRAPTO_RELAY_TOKEN` (both; a lone one is ignored, as in the Go client). Loopback only. If it does not answer `GET /admin/v1/health`, the call fails: no second relay is started behind the user's back. `owned = false`.
2. `<run dir>/relay.json` (`FRAPTO_HOME` or the per-OS directory of spec §4.1, same rules as `relay/internal/paths`) **and** a 200 from `/admin/v1/health`. A file with no answer is stale and counts as no relay. `owned = false`.
3. Otherwise start the sidecar (`frapto-relay serve`) and wait up to 10 s for `relay.json` + health. `owned = true` only if the pid in `relay.json` is the pid of the child started here; if another instance won the lock the child exits and the result is `owned = false`.

`relay_reconnect()` re-reads (token rotation: the relay rewrites `relay.json`; the page re-fetches and reopens the event stream). If this app started a sidecar earlier in this run and it is gone, reconnect starts it again (the "relay missing" gate's retry is the restart path); if the app only ever attached to someone else's relay, reconnect never starts one. A start is single-flight: a live child is never replaced, and a connect during a start waits for it. The sidecar does not inherit `FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN`.

Failures cross IPC as the fixed codes `relay_missing` / `start_failed`. The page treats any rejection as "no relay" (the gate), a 401/403 from health as `auth_failed`.

Deviations from the spec text, forced by the relay as it is (Go is frozen in this phase): `frapto-relay serve` has no `--mode desktop` flag and always writes `mode = "daemon"`, so the sidecar is started as plain `serve`; liveness is decided by the health answer only (the Go client also checks the pid, which needs an OS dependency in Rust).

### Secret hygiene

- The token reaches the page only as the return value of the two commands. It is not in a URL, an argument list (the sidecar gets `serve` only; the relay makes its own token), an environment variable we set, a log, or an error. `relay-link`'s `Token` prints `[redacted]`; its errors never contain file content, a path or a URL (serde's own messages can quote values, so they are replaced by fixed ones).
- The health probe carries no credentials and follows no redirects, and only runs against loopback addresses.
- The sidecar's stdout and stderr are drained and dropped, never printed.
- `relay.json` readable by group/others still loads but logs a fixed warning (no token, no path).
- The page gets no `shell`, `fs`, `http`, `opener` or `dialog` permission. `csp.test.ts` enforces: capabilities list only the two `core:event` listen permissions and the declared `allow-*` commands, those match `build.rs` and what the page invokes, no remote origin, no `assetProtocol`, no `dangerous*` flag, no output macro with interpolation in `lib.rs`.
- `tauri.conf.json` `app.security.csp` equals `csp.ts` (`csp.test.ts`).

### Closing, quitting, reloading

- The window's close button only hides it (`prevent_close` + `hide`). The relay and the page keep running in the tray, so drafts survive. The tray has "Show" and "Quit" only (labels follow `LC_ALL` / `LC_MESSAGES` / `LANG`: Japanese for `ja*`, English otherwise).
- Quit (tray "Quit", Cmd+Q, Dock Quit): Rust always asks. It emits `frapto://quit-requested`; the page answers `quit_ack(unsaved)`. Clean: Rust stops an owned relay and exits. Unsaved: Rust shows the window and stays, and the page asks ("Discard and quit" calls `relay_quit`; "Keep editing" does nothing). No answer within 3 s: Rust shows the window and stays, unless the page last reported clean (`report_unsaved`), in which case it quits. The reported state is reset on every page load and a failed report is retried by the page. It never quits silently over unsaved work. There is no `beforeunload`. Cmd+Q arrives as `ExitRequested{code:None}` and takes this path; the Dock icon shows the hidden window (`Reopen`); a left tray click shows it.
- Reload keys (F5, Ctrl/Cmd+R, with or without Shift) are held back while drafts exist and confirmed in the page. A reload from a webview context menu or developer tools is not covered.
- Stopping: only a relay this app started is stopped (SIGTERM, then kill after 10 s, on Unix; Windows kills the process at once and waits up to 3 s for it to be gone: NOT graceful, and it leaves a stale `relay.json` that the next start treats as stale. The Go relay has no shutdown request on its Admin API; a relay-side stop mechanism is a followup). An attached relay is never touched.
- What counts as unsaved: a route draft or conflict (`useHeldRoute`) and settings text that differs from the saved file. A key value typed into the key form is deliberately not a draft.

### Verified here / not verified

Verified: `cargo test -p relay-link` (incl. the real-relay test: path from `FRAPTO_HOME`, `relay.json` schema, health, pid ownership, SIGTERM shutdown); `cargo check --target x86_64-pc-windows-gnu` of the whole shell (type-checks `lib.rs`, the capability and command names via `tauri-build`, the generated context from `tauri.conf.json`; the `cfg(unix)` code is not compiled by it); the page side (Vitest).

Not verified: building or running on Linux (WebKitGTK) / macOS (WKWebView) / Windows (WebView2); the tray; hide-on-close; `RunEvent::ExitRequested` / `Reopen` behaviour (`code: None` is assumed to cover Cmd+Q and last-window-closed); the quit event round trip and its 3 s timeout; the narrowed `core:event` permissions (if the page cannot listen, the timeout keeps the app open: broaden to `core:default` then); the tray left click; the `cfg(unix)` stop path; sidecar spawn and `externalBin` bundling; `tauri build --no-bundle`; the icons are a generated placeholder.

Known limits: on Unix `kill -TERM <pid>` could hit a reused pid in the tiny window after the child died unnoticed; there is no single-instance plugin (a second launch starts a second shell that attaches to the same relay).

### Manual acceptance checklist (on each OS, after CI is green)

1. Start with no relay: the app starts one, the dashboard loads, `owned` is true (relay process is a child of the app). Quit from the tray: the relay process ends and `relay.json` is no longer answered.
2. Start a relay first (`frapto-relay serve`), then the app: it attaches (no second process), and Quit leaves that relay running.
3. `frapto-relay token rotate` while attached: the page recovers (reconnect) without a restart.
4. Close the window: it hides, the tray stays, "Show" brings the same page back with drafts intact.
5. macOS: Cmd+Q with a clean page quits; with unsaved work the window shows and stays; clicking the Dock icon after closing the window shows it. Kill the relay (owned) and press retry on the gate: it restarts.
5b. Edit a route order (unsaved), choose Quit: the dialog appears; "Keep editing" keeps everything; "Discard and quit" quits. Same for F5 / Ctrl+R.
6. `FRAPTO_RELAY_URL` set to a dead address: the "relay missing" gate shows and no relay is started.
7. DevTools network/console show no token anywhere (URL, headers other than Authorization / the WebSocket subprotocol, console).
8. No CSP violation in the console during a normal session; Japanese and English tray labels.
