// SPDX-License-Identifier: Apache-2.0
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { baseConfig, startRelay, type RunningRelay } from './relay';
import { watchContext, type Watch } from './secrets';

export { expect };

type Fixtures = {
  /** Tables appended to the base config.toml (server table with a free port is always present). */
  relayExtra: string;
  relay: RunningRelay;
  /** Collects console, requests, sockets; fails the test at the end on any leak or CSP violation. */
  watch: Watch;
  /** A page connected through the manual form (web mode), English, light, 1280. */
  connected: Page;
};

export const UI_PREFS = { lang: 'en', theme: 'light' } as const;

/** What the Tauri shell would give the page, from the real relay.json (read fresh each call). */
export async function installTauriShim(context: BrowserContext, relay: RunningRelay) {
  const { readFileSync } = await import('node:fs');
  await context.exposeFunction('__e2eRelayJson', (): string | null => {
    try {
      return readFileSync(relay.discoveryPath, 'utf8');
    } catch {
      return null;
    }
  });
  // Test-only: stands in for window.__TAURI_INTERNALS__ (what @tauri-apps/api calls).
  // Rust's `relay_connection`/`relay_reconnect` become a read of the real relay.json;
  // a missing or unreadable file rejects with the fixed code Rust uses.
  await context.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Tauri globals are untyped
    const w = window as unknown as Record<string, any>;
    let cb = 1;
    const callbacks = new Map<number, unknown>();
    w['__TAURI_INTERNALS__'] = {
      transformCallback(f: unknown) {
        const id = cb++;
        callbacks.set(id, f);
        return id;
      },
      unregisterCallback(id: number) {
        callbacks.delete(id);
      },
      convertFileSrc: (p: string) => p,
      async invoke(cmd: string) {
        if (cmd === 'relay_connection' || cmd === 'relay_reconnect') {
          const raw = await w['__e2eRelayJson']();
          if (!raw) throw 'relay_missing';
          try {
            const d = JSON.parse(raw);
            return { base_url: d.base_url, token: d.token, mode: 'daemon', owned: false };
          } catch {
            throw 'relay_missing';
          }
        }
        if (cmd === 'plugin:event|listen') return cb++;
        return null;
      },
    };
    w['__TAURI_EVENT_PLUGIN_INTERNALS__'] = { unregisterListener() {} };
  });
}

export async function manualConnect(page: Page, relay: RunningRelay) {
  await page.getByLabel('Relay address').fill(relay.baseUrl);
  await page.getByLabel('Token', { exact: true }).fill(relay.token);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
}

export const test = base.extend<Fixtures>({
  relayExtra: ['', { option: true }],
  relay: async ({ relayExtra }, use, testInfo) => {
    const relay = await startRelay({ config: (port) => baseConfig(port, relayExtra) });
    try {
      await use(relay);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        // The relay's own log (it never prints tokens or key values; the secret scan checks that).
        await testInfo.attach('relay-stdout', { body: relay.stdout(), contentType: 'text/plain' });
        await testInfo.attach('relay-stderr', { body: relay.stderr(), contentType: 'text/plain' });
      }
      await relay.dispose();
    }
  },
  watch: [
    async ({ context, relay }, use) => {
      await context.addInitScript(({ lang, theme }) => {
        if (location.protocol !== 'http:') return; // about:blank has no storage
        if (!localStorage.getItem('frapto.ui')) {
          localStorage.setItem('frapto.ui', JSON.stringify({ lang, theme }));
        }
      }, UI_PREFS);
      const watch = await watchContext(context);
      watch.secret(relay.token, 'token');
      await use(watch);
      watch.secret(relay.token, 'token');
      const found = await watch.verify();
      expect(found, 'secrets found where they must not be').toEqual([]);
      expect(watch.cspViolations, 'CSP violations').toEqual([]);
      expect(watch.pageErrors, 'uncaught page errors').toEqual([]);
    },
    { auto: true },
  ],
  connected: async ({ page, relay, watch }, use) => {
    void watch;
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto('/');
    await manualConnect(page, relay);
    await page.getByRole('navigation', { name: 'Main' }).waitFor();
    await use(page);
  },
});
