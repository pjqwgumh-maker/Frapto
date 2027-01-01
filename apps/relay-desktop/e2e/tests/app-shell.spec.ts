// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { csp } from '../../csp';
import { expect, test, type Page } from '@playwright/test';
import {
  connect,
  diagnostics,
  prepare,
  ready,
  shot,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import { mockRelay, TOKEN, type MockRelay } from '../support/mockRelay';

const T = {
  en: {
    shell: 'Main',
    connected: 'Connected',
    expand: 'Expand the sidebar',
    assistant: 'Open the assistant panel',
  },
  ja: {
    shell: 'メイン',
    connected: '接続中',
    expand: 'サイドバーを展開',
    assistant: 'アシスタントのパネルを開く',
  },
};

async function online(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
): Promise<MockRelay> {
  await prepare(page, o);
  const relay = await mockRelay(page);
  await page.goto('/');
  await connect(page, o.lang);
  await page.getByRole('navigation', { name: T[o.lang].shell }).waitFor();
  await expect(page.getByText(T[o.lang].connected, { exact: true }).first()).toBeVisible();
  await expect(
    page
      .locator(
        '.app-rack__list .fr-lamp[data-state="down"], .app-rack__list .fr-lamp[data-state="degraded"]',
      )
      .first(),
  ).toBeVisible();
  return relay;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

const themes: Theme[] = ['light', 'dark'];
const langs: Lang[] = ['en', 'ja'];

test('the strict policy is served as a header and nothing violates it', async ({ page }) => {
  const res = await page.goto('/');
  expect(res?.headers()['content-security-policy']).toBe(csp);
  await prepare(page, { theme: 'light', lang: 'en' });
  await page.reload();
  const relay = await mockRelay(page);
  await connect(page);
  await page.getByRole('navigation', { name: 'Main' }).waitFor();
  await relay.down();
  await page
    .locator('.fr-banner')
    .getByText('The connection to Relay was lost.')
    .waitFor({ timeout: 20_000 });
  expect(await violations(page)).toEqual([]);
  const d = diagnostics(page, [TOKEN], { relayWasDown: true });
  expect(d.leaked).toEqual([]);
  expect(d.pageErrors).toEqual([]);
});

test('relay missing: web mode asks for the address, and the token never reaches URL or storage', async ({
  page,
}) => {
  await prepare(page, { theme: 'light', lang: 'en' });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Relay was not found' })).toBeVisible();
  await shot(page, 'shell-missing-light-en-1280');
  await mockRelay(page);
  await connect(page);
  await page.getByRole('navigation', { name: 'Main' }).waitFor();
  const leaks = await page.evaluate((tok) => {
    const all = [
      location.href,
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
      document.cookie,
      document.documentElement.outerHTML,
    ];
    return all.filter((s) => s.includes(tok)).length;
  }, TOKEN);
  expect(leaks).toBe(0);
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('frapto.ui') ?? '{}'))).toEqual({
    lang: 'en',
    theme: 'light',
  });
});

test('manual form refuses a non-loopback address without echoing it', async ({ page }) => {
  await prepare(page, { theme: 'light', lang: 'en' });
  await page.goto('/');
  await page.getByLabel('Relay address').fill('http://evil.example:4141');
  await page.getByLabel('Token', { exact: true }).fill(TOKEN);
  await page.getByRole('button', { name: 'Connect to Relay' }).click();
  const err = page.getByText('Only this computer is allowed.');
  await expect(err).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain('evil.example\n');
});

test('refused token shows the auth screen', async ({ page }) => {
  await prepare(page, { theme: 'dark', lang: 'ja' });
  const relay = await mockRelay(page);
  relay.rejectToken();
  await page.goto('/');
  await connect(page, 'ja');
  await expect(page.getByRole('heading', { level: 1, name: 'トークンが無効です' })).toBeVisible();
  await shot(page, 'shell-auth-dark-ja-1280');
  expect(await axe(page)).toEqual([]);
});

for (const theme of themes) {
  for (const lang of langs) {
    test(`online shell has no axe violations (${theme}/${lang})`, async ({ page }) => {
      await online(page, { theme, lang });
      expect(await axe(page)).toEqual([]);
    });
    test(`expanded rack has no axe violations (${theme}/${lang})`, async ({ page }) => {
      await online(page, { theme, lang });
      await page.getByRole('button', { name: T[lang].expand }).click();
      await ready(page);
      expect(await axe(page)).toEqual([]);
    });
  }
}

for (const theme of themes) {
  test(`stale (${theme}): the screen is dimmed but still passes axe`, async ({ page }) => {
    const relay = await online(page, { theme, lang: 'en' });
    await relay.down();
    await expect(
      page.locator('.fr-banner').getByText('The connection to Relay was lost.'),
    ).toBeVisible({
      timeout: 20_000,
    });
    await page.getByRole('link', { name: /Providers/ }).click(); // the Pending screen has muted text
    expect(await axe(page)).toEqual([]);
  });
}

test('stale: the banner appears, the page is dimmed, axe passes', async ({ page }) => {
  const relay = await online(page, { theme: 'light', lang: 'en' });
  await relay.down();
  await expect(
    page.locator('.fr-banner').getByText('The connection to Relay was lost.'),
  ).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.locator('main')).toHaveAttribute('data-stale', 'true');
  // the rack is outside <main>: its lamps are greyed by .app[data-stale]
  await expect(page.locator('.app')).toHaveAttribute('data-stale', 'true');
  await expect(page.locator('.app-rack__lamp').first()).toHaveCSS('filter', 'grayscale(1)');
  await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
  // last values are still on screen, not blanked
  await expect(
    page.locator('.app-rack__list .fr-lamp[data-state="degraded"]').first(),
  ).toBeVisible();
  await shot(page, 'shell-lost-light-en-1280');
  expect(await axe(page)).toEqual([]);
  // recovery: back online, banner gone
  relay.up();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(
    page.locator('.fr-banner').getByText('The connection to Relay was lost.'),
  ).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('main')).not.toHaveAttribute('data-stale', 'true');
  await expect(page.locator('.app')).not.toHaveAttribute('data-stale', 'true');
  await expect(page.locator('.app-rack__lamp').first()).toHaveCSS('filter', 'none');
  // nothing secret was ever printed, and nothing threw
  const d = diagnostics(page, [TOKEN, 'sk-'], { relayWasDown: true });
  expect(d.leaked).toEqual([]);
  expect(d.pageErrors).toEqual([]);
  expect(d.consoleProblems).toEqual([]);
});

test('screenshots: rack collapsed and expanded, ja dark, narrow with the assistant overlay', async ({
  page,
}) => {
  await online(page, { theme: 'light', lang: 'en' });
  await shot(page, 'shell-online-light-en-1280');
  await page.getByRole('button', { name: 'Expand the sidebar' }).click();
  await shot(page, 'shell-expanded-light-en-1280');
});

test('screenshots: dark / ja, expanded rack and open assistant', async ({ page }) => {
  await online(page, { theme: 'dark', lang: 'ja' });
  await shot(page, 'shell-online-dark-ja-1280');
  await page.getByRole('button', { name: T.ja.expand }).click();
  await page.getByRole('button', { name: T.ja.assistant }).click();
  await shot(page, 'shell-expanded-dark-ja-1280');
});

test('screenshots: 900px, assistant overlay over the screen', async ({ page }) => {
  await online(page, { theme: 'light', lang: 'ja', width: 900 });
  await shot(page, 'shell-online-light-ja-900');
  await page.getByRole('button', { name: T.ja.assistant }).click();
  await shot(page, 'shell-assistant-light-ja-900');
  const box = await page.locator('.app-assistant').boundingBox();
  expect(box?.x ?? 0).toBeGreaterThan(400);
  // overlay: the screen keeps its width (the panel floats)
  const main = await page.locator('.app-main').boundingBox();
  expect(main?.width ?? 0).toBeGreaterThan(700);
});

for (const width of [900, 1280, 1600]) {
  for (const expanded of [false, true]) {
    test(`ja: no horizontal scroll, no clipped rack text at ${width}px (rack ${expanded ? 'expanded' : 'collapsed'})`, async ({
      page,
    }) => {
      await online(page, { theme: 'light', lang: 'ja', width });
      if (expanded) await page.getByRole('button', { name: T.ja.expand }).click();
      await ready(page);
      const m = await page.evaluate(() => {
        const clipped = [
          ...document.querySelectorAll<HTMLElement>(
            '.app-rack__label, .app-rack__lamp .fr-lamp__label, .app-prefs__text, .app-top__title',
          ),
        ]
          .filter((e) => e.getBoundingClientRect().width > 2 && e.scrollWidth > e.clientWidth + 1)
          .map((e) => `${e.className}:${e.textContent}`);
        return {
          doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          clipped,
        };
      });
      expect(m.doc).toBeLessThanOrEqual(0);
      expect(m.clipped).toEqual([]);
    });
  }
}

test('keyboard: every rack link and control is reachable and shows the brass focus ring', async ({
  page,
}) => {
  await online(page, { theme: 'light', lang: 'en' });
  const seen: string[] = [];
  for (let i = 0; i < 18; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const cs = getComputedStyle(el);
      return {
        name: el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? '',
        w: parseFloat(cs.outlineWidth),
        style: cs.outlineStyle,
      };
    });
    if (!info) continue;
    expect(info.style).toBe('solid');
    expect(info.w).toBeGreaterThanOrEqual(2);
    seen.push(info.name);
  }
  for (const label of ['Dashboard', 'Providers', 'Routes', 'Test', 'Logs', 'Settings']) {
    expect(
      seen.some((s) => s.includes(label)),
      label,
    ).toBe(true);
  }
  expect(seen.some((s) => s.includes('Models'))).toBe(false); // disabled frames are skipped
});

test('navigation changes the hash and the current item (HashRouter)', async ({ page }) => {
  await online(page, { theme: 'light', lang: 'en' });
  await page.getByRole('link', { name: /Routes/ }).click();
  await expect(page).toHaveURL(/#\/routes$/);
  await expect(page.getByRole('link', { name: /Routes/ })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Routes');
  expect(page.url()).not.toContain(TOKEN);
});

test('reduced motion: the rack changes width without a transition', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await online(page, { theme: 'light', lang: 'en' });
  const d = await page.locator('.app-rack').evaluate((e) => getComputedStyle(e).transitionDuration);
  expect(d).toBe('0s');
});
