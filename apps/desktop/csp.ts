// SPDX-License-Identifier: Apache-2.0

/**
 * The single source of the Content-Security-Policy. Three places use it:
 *   - vite.config.ts serves it as a response header from `vite preview` (the
 *     policy the E2E suite runs under);
 *   - src-tauri/tauri.conf.json `app.security.csp` must equal it (csp.test.ts enforces
 *     that once the shell exists, Task 7);
 *   - docs/desktop.md quotes it.
 * No inline script, no eval, no remote script / font / image / style.
 * Connections go to the loopback relay and to Tauri's IPC only.
 */
function policy(o: { script: string[]; style: string[] }): string {
  return [
    "default-src 'none'",
    `script-src ${o.script.join(' ')}`,
    `style-src ${o.style.join(' ')}`,
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export const csp: string = policy({ script: ["'self'"], style: ["'self'"] });

/**
 * `vite dev` only. The dev server injects a `<style>` per CSS module (HMR) and
 * an inline script for React Fast Refresh, which the strict policy rightly
 * refuses. The relaxation exists in serve mode only; `vite build` output and
 * `vite preview` (and so the E2E suite and the Tauri app) use `csp` unchanged.
 */
export const devCsp: string = policy({
  script: ["'self'", "'unsafe-inline'"],
  style: ["'self'", "'unsafe-inline'"],
});
