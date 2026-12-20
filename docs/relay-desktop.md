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

## Connection

- Tauri: `relay_connection` / `relay_reconnect` commands return `{base_url, token, mode, owned}` (UNVERIFIED: not built or run in the authoring environment; the Rust side is Task 14).
- Web mode (development and E2E): the person enters a loopback address and the token. They are held in memory only and never reach the URL, storage or the console.
- The only thing written to `localStorage` is `frapto.ui` = `{lang, theme}`.
