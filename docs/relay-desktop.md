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

- Tauri: `relay_connection` / `relay_reconnect` commands return `{base_url, token, mode, owned}` (UNVERIFIED: not built or run in the authoring environment; the Rust side is Task 14).
- Web mode (development and E2E): the person enters a loopback address and the token. They are held in memory only and never reach the URL, storage or the console.
- The only thing written to `localStorage` is `frapto.ui` = `{lang, theme}`.
