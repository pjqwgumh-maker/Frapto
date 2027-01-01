# Relay Desktop

Relay Desktop is the graphical front end of Relay: one window for keys, providers, routes (the patch bay), the test chat, the request log and the config file. It is a React page (`apps/relay-desktop`) that talks to a running `frapto-relay` through its Admin API, plus a thin Tauri shell (`apps/relay-desktop/src-tauri`) that starts or attaches to the relay and keeps the token out of the page.

Status (Phase 2b): the page is complete and verified against the real `frapto-relay` binary (Vitest, Playwright, axe, keyboard-only flows). Phase 2b added the assistant panel, the route simulator, a windowed request log with filters and a scrubber, and the polish listed in `docs/superpowers/plans/2026-12-28-relay-phase-2b-desktop-polish-followups.md`. **The Tauri shell has never been built or run in the authoring environment** (see "Tauri shell" below), and several things a browser test cannot show are still unchecked (see "Not verified"). Still out of scope, present only as disabled rack items or not at all: usage graphs, a models screen, autostart, auto-update, assistant tools or streaming, saving assistant conversations, simulating with a request body.

## Running it

```sh
pnpm install --frozen-lockfile
pnpm dev                      # vite dev server on http://127.0.0.1:5173 (web mode)
frapto-relay serve            # in another terminal; the page asks for its address and token
```

In web mode the page asks for the relay address (loopback only) and the token from `relay.json`. Both stay in memory; a reload asks again. The only thing stored is the language and theme choice (`frapto.ui` in `localStorage`). Add the page's origin to the relay's `allowed_origins` (for the dev server `http://127.0.0.1:5173`).

```sh
pnpm --filter relay-desktop build           # dist/, strict CSP, fonts bundled
pnpm --filter relay-desktop test            # Vitest (jsdom), includes the CSP/capabilities checks
pnpm --filter relay-desktop typecheck
cargo test -p relay-link                    # the shell's plain-Rust logic (src-tauri/relay-link)
pnpm check:notice                           # every bundled font is listed in NOTICE
pnpm --filter relay-desktop exec tauri dev  # UNVERIFIED: needs WebKitGTK / WKWebView / WebView2
```

## End-to-end tests

`pnpm --filter relay-desktop e2e` runs Playwright (Chromium, `workers: 2`) against `vite build && vite preview`. `globalSetup` builds the real relay (`go build ./cmd/frapto-relay` from `relay/`, or uses `FRAPTO_E2E_RELAY_BIN`). Every test starts its own relay with a fresh `FRAPTO_HOME` and `FRAPTO_SECRETS_BACKEND=file`, and uses the `fake` provider, so nothing needs a network or a keychain. In a sandbox without a system browser set `PLAYWRIGHT_BROWSERS_PATH`; in CI run `playwright install chromium`.

- `flow.spec.ts` ("all through the GUI"): key, providers, route, test chat, fallback visible. This is the spec's Phase 2 completion check without a WebView.
- `secrets.spec.ts` and the `watch` fixture (every test): key values and the token are looked for in the DOM, URL, storage, cookies, console, page errors, WebSocket URLs and frames and request bodies; CSP violations and requests to foreign hosts fail the test.
- `a11y.spec.ts`: axe (WCAG 2.0/2.1 A and AA) on every screen and dialog, light and dark, English and Japanese, plus a reduced-motion check. `keyboard.spec.ts`: the main flow with the keyboard only, and focus handling in every dialog.
- `matrix.spec.ts`: every screen x light/dark x ja/en x 900/1280/1600 px, from a relay with fallback history, a resting key, a turned-off key, an unresolved reference and long names. It writes the pictures to `apps/relay-desktop/e2e/__shots__/` (git-ignored) and asserts no sideways scroll, no clipped text, no covered controls. The pictures are looked at by a person (the critique is in the followups document); they are not pixel goldens.
- Phase 2b specs: `assistant.spec.ts` (every panel state, errors, keyboard, 900px overlay, hostile replies, what leaves), `assistant-handover.spec.ts` (proposal to draft, one PUT with `If-Match`, conflicts, host warning, "ask about this" entries), `simulate.spec.ts` and `simulate-real.spec.ts` (replay; nothing upstream, against the real relay), `logs-window.spec.ts` and `logs-scrubber.spec.ts` (2,000-row window, keyboard, filters, scrubber, failure states), `a11y-2b.spec.ts`, `whole-app.spec.ts` (one announcer, no token or key in what the assistant sends, hostile replies, forced colors, 200% text, Tab sweep), `ja-wrap.spec.ts` (no short orphan last line in Japanese), `design-probe.spec.ts` (the matrix's design check can name each refused look). The matrix also asserts that no screen uses upper-case labels, drop shadows, gradient washes, bubble corners, large numerals, or the Operator ink outside model-written text.
- `installTauriShim` stands in for `window.__TAURI_INTERNALS__` so the app-mode paths (reconnect after reload, the quit/reload guard dialog) can be exercised in a browser. It does not exercise any Rust.

## Security model

- The relay is the authority. The page holds a bearer token for the Admin API; it never sees a key value after saving one (the form value is sent once and dropped, lists show the last four characters only, the query cache never holds values).
- The token is never in a URL, `localStorage`, `sessionStorage`, a cookie, the console or an error message. In the Tauri app it arrives as the return value of an IPC command; in web mode it is typed in. The WebSocket carries it as a subprotocol, not in the URL.
- Strict CSP (below): no inline script or style, no remote font, `connect-src` limited to the app itself, IPC and loopback. `frame-ancestors 'none'`, `form-action 'none'`, `object-src 'none'`.
- Tauri capabilities are minimal and checked by tests: no `shell`, `fs`, `http`, `opener` or `dialog` permission for the page.
- Connecting is loopback only. A relay answering on a loopback port is probed without credentials; the probe only shows that something with an Admin API shape answered (a different local service on the port would also read as "Relay answered": a known caveat, see followups).
- CORS: the page runs on its own origin (`tauri://localhost`, `http://tauri.localhost`, or the dev server) and relies on the relay's `allowed_origins`. A foreign origin gets 403 with no CORS headers and is shown as a connection problem.


## Assistant: what it sends and what it cannot do

The assistant is a side panel that answers questions about the relay's own setup ("why did this request fall back?", "add a fallback route"). It is built so that the person always sees what leaves, and so that nothing the model writes can change anything by itself.

What is sent. One non-streaming `chat` call through the relay's own `/v1/chat/completions`, to a route the person chooses. The provider behind that route therefore receives the question and the context, as it would any chat. The body is exactly the messages shown in the review step: a fixed system prompt, up to the last 12 earlier turns of this session, and the new question (at most 2,000 characters). No tools, no functions, no streaming, at most 2,048 reply tokens. Nothing is sent until "Send this" is pressed in the review step; "Ask" only builds the review.

The context. A pack of at most 24 KiB made from an allowlist of fields of the typed `view=assistant` config document and of the read-only Admin API: server settings (listen address, `log_bodies`, allowed hosts and origins), defaults, policy, aliases, routes with their targets, providers (id, type, category, base URL without user info, query or fragment, key references, header names only), keys (id, name, scheme, backend and state; never `masked` or `ref`), health and the 20 latest log rows (route, target, status, class, latency, attempt classes). Lists are capped (50 routes, 20 targets per route, 50 providers, 100 keys, 50 health rows) and say how many were left out. Not sent: comments, header values, fake-provider scripts, unknown keys, request or response bodies, the relay token, key values.

Redaction. Every string that enters the pack goes through the shared redactor of `@frapto/agent-core` (credential-shaped strings, credential-literal lines, zero-width and escape tricks), after the relay token and any other known secret have been registered with it. A base URL is masked before it is parsed. The redactor is a heuristic and can also hide harmless long hex or base64-looking text; it errs toward hiding (see the followups).

What the model's reply can do. Nothing by itself. The reply is parsed as text: control characters, ANSI and OSC sequences and bidi overrides are removed, very long replies are cut, and it is shown as plain text (no HTML, no links, no images, no Markdown rendering). A fenced TOML block in the reply is checked as a proposal. A proposal is refused, with a fixed reason and no button, when it is longer than 8 KiB, is not valid TOML, contains a credential literal (keys must be `keychain:` or `env:` references), touches `[server]`, sets a `base_url` that is not plain `http(s)`, or does not fit the config schema. An accepted proposal can only be handed to the config editor as a draft ("Review in the config editor"). Hand-over writes nothing: the diff is shown, and saving is the existing save with `If-Match`, so a change made by someone else meanwhile still ends in the conflict dialog. A proposal that moves a provider to another host, or points a provider or header at a new key reference, is stopped at a dialog that says where a key would go (before and after) and only then reaches the draft, where the notice repeats it under "Check before you save". Unsaved edits in the editor are never replaced without showing them and asking.

What cannot be turned off. There is no setting that sends without review, applies a proposal without the diff and save, remembers "do not ask again", or relaxes a refusal. The assistant code has no reference to any write method of the Admin API: `AssistantPort` is the read methods plus `chat`, a lint rule (tested in `eslintRule.test.ts`) fails on a write-method import inside the assistant, and a test lists the methods the hook calls. Proposals cannot delete a provider or a route. Errors are fixed sentences with a next step; text from the relay, the provider or the model is never put in an error, the console or a message. This holds for the Phase 2b features only (assistant, simulate, request log). The screens of Phase 2a-2 (Providers, Keys, Settings, Test chat and the Routes dialogs) still print the relay's own validation and error text as it is, which can echo a value the person typed; `i18n/peerText.test.ts` keeps the list of files that read such text closed, and the followups name every one. The conversation is kept in memory for the session only (at most 20 turns) and is gone on reload.

## Simulate: what it means

"Simulate" on a route asks the relay (`POST /routes/{name}:simulate`) which targets a request to that route would try, in which order and why some would be skipped, and replays that as cords lighting up along the route. It is a dry run and says so on screen every time. It makes no upstream call, spends no key, writes no log row and changes no state; the E2E test `simulate-real.spec.ts` checks the log count, the config ETag and the key health before and after, against the real relay.

What it does not check: whether a target supports what a real request needs (tools, images, context length), budgets, or which key of a provider a live request would rotate to. It reports the relay's remembered circuit and cooldown state, not whether the upstream answers right now. It follows the saved configuration: when the route has unsaved edits the screen says so and does not replay the unsaved order. An unknown reason code is shown as a fixed sentence, never as the relay's text. With `prefers-reduced-motion` the final state appears at once. The replay is capped at 6 seconds however many steps there are.

## Request log: windowing and filters

The list is windowed: only the rows near the viewport are in the DOM (about 40, however many are held; at most 2,000 are kept), every row has a fixed height so the window can be computed, and each row carries `aria-posinset` and `aria-setsize` so assistive technology reads "row 812 of 2,000". Keyboard movement (arrows, Home, End, PageUp, PageDown) renders the target row before it takes focus, the focused row stays rendered while it is scrolled out so Tab can find the list again, and new requests wait behind a "Show new requests" button while the person reads, so nothing moves under the pointer. The scrubber (a slider drawn as a tape measure, with failure bursts marked) moves through the loaded log.

Filter coverage. The relay's `/logs` endpoint filters only by route, time (`since`), errors and a `limit` of at most 1,000. Outcome, target and text search are applied in the page over the rows that are loaded. When such a filter is on, the list reads older rows (up to what the relay returns at once) and the counts say how far they cover ("Counts cover the newest N requests"). Beyond that, choosing a route or "Failed requests only" reaches further back. A filter that matches nothing, a log that could not be read, and a log that is empty are three different screens, each with a way forward.

## Not verified

Checked only in Chromium under Playwright (with emulation where noted) and never on the real thing: the Tauri build and run; input method editing (IME) in a real WebView, including Enter while composing; VoiceOver and NVDA; real high-contrast or forced-colors modes (emulated); real browser zoom and OS text scaling (emulated at 200%); the 380 ms replay motion at real speed (the harness uses a fake clock); Japanese phrase breaking outside Chromium 119+ (`word-break: auto-phrase` is ignored elsewhere, and a line may then end in a short orphan); Windows and macOS fonts; and the quality of real model answers. The manual checklist is in the Phase 2b followups document.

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

> **UNVERIFIED at runtime: the shell was never built into an app (`tauri build`) or run in the
> authoring environment.** It was written without WebKit/GTK; the compile checks listed at the end
> were added later, once the WebKitGTK development packages were installed. CI (`desktop.yml`, job
> `tauri`, Linux / macOS / Windows) is the first build of the whole app. What was checked here, and
> what was not, is listed at the end.

### Layout

- `src-tauri/relay-link/`: plain Rust, no Tauri. Discovery file parsing, loopback check, run-dir per OS, attach decision, ownership, quit plan, health probe. **Tested** with `cargo test -p relay-link` (41 unit tests + one test against the real `frapto-relay` binary when `FRAPTO_RELAY_BIN` is set).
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
- What counts as unsaved: a route draft or conflict (`useHeldRoute`), settings text that differs from the saved file, and a provider form with edits (`providerDraftIsDirty`). All three drafts live in stores above the connection gate. A key value typed into the key form is deliberately not a draft. Pointing the app at a different relay (web mode) discards all three; a new token for the same relay keeps them.
- A render error anywhere in the page shows a fixed "something went wrong" screen with a Reload button (`CrashScreen`: an error boundary plus the router's `errorElement`). It never prints the error text or stack.

### Verified here / not verified

Verified (compiled or run here):

- `cargo test -p relay-link --locked` (41 unit tests plus the real-relay test: path from `FRAPTO_HOME`, `relay.json` schema, health, pid ownership, SIGTERM shutdown).
- `cargo check --locked` of the whole shell on the Linux x86_64 host, i.e. `pnpm check:shell`. It compiles `lib.rs` including the `cfg(unix)` code, the capability and command names via `tauri-build`, and the context generated from `tauri.conf.json`. It needs the WebKitGTK development packages (`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf` on Debian/Ubuntu) and a sidecar file in `src-tauri/binaries/` (`node scripts/prepare-sidecar.mjs`).
- `cargo check --locked --target x86_64-pc-windows-gnu`. This target does not compile `cfg(unix)` code: an earlier version of this document relied on it alone, and a duplicate `use` on Unix (E0252) got through. The Linux check above is what covers it.
- The page side (Vitest, Playwright against the real relay).

Not compiled here: anything under `cfg(target_os = "macos")` (a `cargo check --target x86_64-apple-darwin` needs the Apple SDK for the C dependencies, which this environment does not have), and the `cfg(windows)` code beyond what the windows-gnu check type-checks (not MSVC).

Not verified: building the app (`tauri build`) or running it on Linux (WebKitGTK) / macOS (WKWebView) / Windows (WebView2); the tray; hide-on-close; `RunEvent::ExitRequested` / `Reopen` behaviour (`code: None` is assumed to cover Cmd+Q and last-window-closed); the quit event round trip and its 3 s timeout; the narrowed `core:event` permissions (if the page cannot listen, the timeout keeps the app open: broaden to `core:default` then); the tray left click; the `cfg(unix)` stop path; sidecar spawn and `externalBin` bundling; `tauri build --no-bundle` (CI runs it; no result is recorded here yet); the icons are a generated placeholder.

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


## Distributing an unsigned preview build (spec D5)

During v0.x Relay Desktop is distributed unsigned (no Apple Developer ID, no Windows code-signing certificate); signing and notarization come before v1.0 (spec D5). The release page and README must therefore say how to open it. Template (adjust to the artifact names; OS dialogs change between versions, so re-check the wording on each OS at release time. UNVERIFIED here):

> **Opening Relay Desktop (unsigned preview)**
>
> Relay Desktop is not code-signed yet, so your OS will warn you the first time. Check the download first: compare its SHA-256 with `SHA256SUMS` on the release page (`shasum -a 256 <file>` on macOS and Linux, `Get-FileHash <file>` on Windows).
>
> - **macOS**: open the `.dmg`, drag the app to Applications, open it once. When macOS says it cannot verify the developer, open System Settings, Privacy & Security, scroll to the message about the app and choose "Open Anyway", then confirm. (Older macOS: Control-click the app, choose Open.)
> - **Windows**: when "Windows protected your PC" appears, choose "More info", then "Run anyway".
> - **Linux**: `chmod +x Relay-Desktop-*.AppImage`, then run it; or install the `.deb` with your package manager.
>
> The app starts its own Relay if none is running, and attaches to one that is. Your API keys stay in your OS keychain; they are never shown again after you save them.

Japanese version for the README:

> **Relay Desktop の開き方（署名なしプレビュー）**
>
> Relay Desktop はまだコード署名されていないため、初回は OS が警告を出します。先にダウンロードしたファイルの SHA-256 を、リリースページの `SHA256SUMS` と照合してください（macOS / Linux は `shasum -a 256 <ファイル>`、Windows は `Get-FileHash <ファイル>`）。
>
> - **macOS**: `.dmg` を開いてアプリを「アプリケーション」へ移し、一度起動します。「開発元を検証できません」と出たら、システム設定の「プライバシーとセキュリティ」を下へスクロールし、アプリについての表示から「このまま開く」を選んで確定します（古い macOS では、アプリを Control を押しながらクリックして「開く」）。
> - **Windows**: 「Windows によって PC が保護されました」と出たら「詳細情報」を押し、「実行」を選びます。
> - **Linux**: `chmod +x Relay-Desktop-*.AppImage` してから実行します。`.deb` はパッケージマネージャーでインストールします。
