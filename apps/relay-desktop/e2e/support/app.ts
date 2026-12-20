// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RELAY, TOKEN } from './mockRelay';

const logs = new WeakMap<Page, { console: { type: string; text: string }[]; errors: string[] }>();

export type Theme = 'light' | 'dark';
export type Lang = 'ja' | 'en';
export const shotsDir = join(import.meta.dirname, '..', '__shots__');

/** Sets the stored choice before the app starts and records CSP violations. */
export async function prepare(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; height?: number },
) {
  const rec = { console: [] as { type: string; text: string }[], errors: [] as string[] };
  logs.set(page, rec);
  page.on('console', (m) => rec.console.push({ type: m.type(), text: m.text() }));
  page.on('pageerror', (e) => rec.errors.push(`${e.name}: ${e.message}`));
  await page.setViewportSize({ width: o.width ?? 1280, height: o.height ?? 860 });
  await page.addInitScript(
    ({ lang, theme }) => {
      localStorage.setItem('frapto.ui', JSON.stringify({ lang, theme }));
      (window as unknown as { __csp: string[] }).__csp = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        (window as unknown as { __csp: string[] }).__csp.push(
          `${e.violatedDirective} ${e.blockedURI}`,
        );
      });
    },
    { lang: o.lang, theme: o.theme },
  );
}

export async function violations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
}

/** The web-mode manual form, filled with the mock relay's address and token. */
export async function connect(page: Page, lang: Lang = 'en') {
  const url = lang === 'ja' ? 'Relay のアドレス' : 'Relay address';
  const tok = lang === 'ja' ? 'トークン' : 'Token';
  const go = lang === 'ja' ? 'Relay に接続する' : 'Connect to Relay';
  await page.getByLabel(url).fill(RELAY);
  await page.getByLabel(tok, { exact: true }).fill(TOKEN);
  await page.getByRole('button', { name: go }).click();
}

export async function ready(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  // let the ~160ms rack transition and lamp animations settle
  await page.waitForTimeout(250);
}

export async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  const path = join(shotsDir, `${name}.png`);
  await ready(page);
  await page.screenshot({ path });
  return path;
}

/**
 * Everything the page printed or threw since `prepare`. Secrets must never be in
 * it; uncaught errors and console errors must be absent. The browser's own
 * "Failed to load resource" line is allowed only when the test took the relay
 * down on purpose (`relayWasDown`).
 */
export function diagnostics(page: Page, secrets: string[], o: { relayWasDown?: boolean } = {}) {
  const rec = logs.get(page) ?? { console: [], errors: [] };
  const all = [...rec.console.map((c) => c.text), ...rec.errors];
  const leaked = all.filter((t) => secrets.some((s) => t.includes(s)));
  const bad = rec.console.filter(
    (c) =>
      (c.type === 'error' || c.type === 'warning') &&
      !(o.relayWasDown && /Failed to load resource|WebSocket connection/.test(c.text)),
  );
  return {
    leaked,
    pageErrors: rec.errors,
    consoleProblems: bad.map((c) => `${c.type}: ${c.text}`),
  };
}
