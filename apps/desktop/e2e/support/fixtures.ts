// SPDX-License-Identifier: Apache-2.0
import { test as base, expect, type Page } from '@playwright/test';
import { withRelay, UI_ORIGIN, type Rig, type RigOptions } from './relay';
import { watchContext, type Watch } from './secrets';
import { installShell, type Shell } from './shell';

export { expect, UI_ORIGIN };

type Fixtures = {
  /** A real relay in front of a scripted upstream, started for this test only. */
  rig: Rig;
  /**
   * Watches the whole context from its first page: console, requests, responses, page errors, CSP
   * violations. At the end of every test it looks for the relay token everywhere (secrets.ts) and fails
   * on a leak, a CSP violation or an uncaught page error.
   */
  watch: Watch;
  /** A page in web mode (the typed-in form, conversations in memory), connected and at the chat screen. */
  web: Page;
  /** The Tauri stand-in (shell.ts) for this context, installed before any page loads. Not used with `web`. */
  shell: Shell;
  /** A page inside the stand-in shell: the relay details come from `relay_connection`, the chat from `store_*`. */
  shellPage: Page;
};

/** The stored choice (`frapto.ui`), written before the app starts so the language and theme are fixed. */
export const UI_PREFS = { lang: 'en', theme: 'light' } as const;

export const composer = (page: Page) => page.getByRole('textbox', { name: 'Message' });

/** The two fields of the web-mode form, filled the way a person would, and Connect pressed. */
export async function manualConnect(page: Page, relay: { baseUrl: string; token: string }) {
  await page.getByLabel('Relay address').fill(relay.baseUrl);
  await page.getByLabel('Token', { exact: true }).fill(relay.token);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
}

/** Types a line into the composer and presses Send. */
export async function send(page: Page, text: string) {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
}

type Options = {
  /** How the relay and its upstream(s) are set up for the test (`test.use({ rigOptions: { fallback: true } })`). */
  rigOptions: RigOptions;
};

export const test = base.extend<Fixtures & Options>({
  rigOptions: [{}, { option: true }],
  rig: async ({ rigOptions }, use, testInfo) => {
    const rig = await withRelay(rigOptions);
    try {
      await use(rig);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        // The relay's own log (it never prints tokens; the secret scan checks that on every run).
        await testInfo.attach('relay-stderr', {
          body: rig.relay.stderr(),
          contentType: 'text/plain',
        });
      }
      await rig.dispose();
    }
  },
  watch: [
    async ({ context, rig }, use) => {
      await context.addInitScript((prefs) => {
        if (location.protocol !== 'http:') return; // about:blank has no storage
        if (!localStorage.getItem('frapto.ui'))
          localStorage.setItem('frapto.ui', JSON.stringify(prefs));
      }, UI_PREFS);
      const watch = await watchContext(context, [rig.relay.token]);
      watch.bearerOrigin(new URL(rig.relay.baseUrl).origin);
      await use(watch);
      watch.secret(rig.relay.token);
      const found = await watch.verify();
      expect(found, 'the token was found where it must not be').toEqual([]);
      expect(watch.cspViolations, 'CSP violations').toEqual([]);
      expect(watch.pageErrors, 'uncaught page errors').toEqual([]);
    },
    { auto: true },
  ],
  web: async ({ page, rig, watch }, use) => {
    void watch;
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto('/');
    await manualConnect(page, rig.relay);
    await composer(page).waitFor();
    await use(page);
  },
  shell: async ({ context, rig, watch }, use) => {
    void watch;
    await use(await installShell(context, rig));
  },
  shellPage: async ({ page, shell }, use) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto('/');
    await composer(page).waitFor();
    expect(shell.unknownCommands).toEqual([]);
    await use(page);
  },
});
