// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  connect,
  diagnostics,
  prepare,
  ready,
  shotsDir,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import { healthDeep, mockRelay, TOKEN } from '../support/mockRelay';
import {
  firstRunApi,
  mainRoute,
  SECRET_MESSAGE,
  testChatApi,
  type Scenario,
} from '../support/testChatData';

async function openTest(page: Page, o: { theme: Theme; lang: Lang; width?: number }, s: Scenario) {
  await page.goto('about:blank');
  await prepare(page, o);
  const relay = await mockRelay(page, { health: healthDeep, ...testChatApi(s) });
  await page.goto('/#/test');
  await connect(page, o.lang);
  await page.locator('.test-form, .fr-empty').first().waitFor();
  return relay;
}

async function shotAll(page: Page, name: string): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  await ready(page);
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  const w = page.viewportSize()?.width ?? 1280;
  await page.setViewportSize({ width: w, height: Math.max(h, 700) });
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

const send = (lang: Lang) => (lang === 'ja' ? 'テストチャットを送る' : 'Send a test chat');
const base: Scenario = { routes: [mainRoute], chat: 'fallback', defaultChat: 'main' };

const views = [
  ['light', 'en', 1280],
  ['dark', 'ja', 1280],
  ['light', 'ja', 900],
] as const;

test('shots: test chat, fallback served and every target failed', async ({ page }) => {
  for (const [theme, lang, width] of views) {
    for (const chat of ['fallback', 'all_failed'] as const) {
      await openTest(page, { theme, lang, width }, { ...base, chat });
      await shotAll(page, `testchat-idle-${theme}-${lang}-${width}`);
      await page.getByRole('button', { name: send(lang) }).click();
      await page.locator('.test-trace .trace').waitFor();
      console.log(await shotAll(page, `testchat-${chat}-${theme}-${lang}-${width}`));
      expect(await axe(page)).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);
    }
  }
});

test('shots: timeout is outcome unknown; no routes invites creating one', async ({ page }) => {
  await openTest(page, { theme: 'light', lang: 'en' }, { ...base, chat: 'timeout' });
  await page.getByRole('button', { name: send('en') }).click();
  await page.locator('.test-result[data-kind="unknown"]').waitFor();
  console.log(await shotAll(page, 'testchat-unknown-light-en-1280'));
  expect(await axe(page)).toEqual([]);
  await openTest(page, { theme: 'dark', lang: 'ja' }, { ...base, routes: [] });
  console.log(await shotAll(page, 'testchat-noroutes-dark-ja-1280'));
  expect(await axe(page)).toEqual([]);
});

test('keyboard: the form is reachable and sending announces the outcome; nothing leaks', async ({
  page,
}) => {
  await openTest(page, { theme: 'light', lang: 'en' }, base);
  const box = page.getByLabel('Message');
  await box.fill(SECRET_MESSAGE);
  await box.press('Tab');
  await expect(page.getByRole('button', { name: send('en') })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Answered' })).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['frapto.ui']);
  expect(await page.evaluate(() => location.href)).not.toContain(SECRET_MESSAGE);
  expect(await violations(page)).toEqual([]);
  const d = diagnostics(page, [TOKEN, SECRET_MESSAGE]);
  expect(d.leaked).toEqual([]);
  expect(d.pageErrors).toEqual([]);
  expect(d.consoleProblems).toEqual([]);
});

/**
 * Starts on an empty relay (first run begins), then moves the stand-in relay along and sends
 * the event a real relay would, as a person would see it advance while setup is open.
 */
async function openDash(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
  stage: 0 | 1 | 2 | 3,
) {
  await page.goto('about:blank');
  await prepare(page, o);
  const empty = { ...healthDeep, providers: [], routes: [] };
  const data = { health: empty as unknown, ...firstRunApi(0) };
  const relay = await mockRelay(page, data);
  await page.goto('/');
  await connect(page, o.lang);
  await page.locator('.setup').waitFor();
  if (stage > 0) {
    const next = firstRunApi(stage);
    data.handle = next.handle as NonNullable<typeof data.handle>;
    if (stage >= 2) data.health = healthDeep;
    relay.emit({ seq: 2, type: 'config.reloaded', ts: '2026-12-20T09:00:00Z', data: {} });
    await page
      .locator(
        `.setup-step[data-step="${['key', 'provider', 'route', 'test'][stage]}"][data-state="next"]`,
      )
      .waitFor();
  }
}

test('shots: first run at 0, 1, 2 and 3 steps done', async ({ page }) => {
  for (const [theme, lang, width] of views) {
    for (const stage of [0, 1, 2, 3] as const) {
      if (stage === 3 && width !== 1280) continue;
      await openDash(page, { theme, lang, width }, stage);
      if (stage === 0) {
        await page
          .getByRole('button', { name: lang === 'ja' ? 'キーを追加する' : 'Add a key' })
          .focus();
      } else await page.locator('.setup-step[data-state="next"] button').focus();
      console.log(await shotAll(page, `firstrun-${stage}-${theme}-${lang}-${width}`));
      expect(await axe(page)).toEqual([]);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
        ),
      ).toBe(false);
    }
  }
});

/** WCAG relative luminance of a computed `rgb(...)` or `color(srgb ...)` colour. */
function luminance(css: string): number {
  const unit = css.startsWith('color(') ? 1 : 255;
  const [r, g, b] = (css.match(/\d+(\.\d+)?/g) ?? ['0', '0', '0']).slice(0, 3).map((v) => {
    const c = Number(v) / unit;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
}

test('the primary Send button keeps 4.5:1 in every theme, idle and under the pointer', async ({
  page,
}) => {
  for (const [theme, lang] of [
    ['light', 'en'],
    ['dark', 'ja'],
    ['dark', 'en'],
    ['light', 'ja'],
  ] as const) {
    await openTest(page, { theme, lang }, base);
    const button = page.getByRole('button', { name: send(lang) });
    for (const hover of [false, true]) {
      if (hover) await button.hover();
      else await page.mouse.move(0, 0);
      const colours = await button.evaluate((el) => {
        const s = getComputedStyle(el);
        return { fg: s.color, bg: s.backgroundColor, opacity: s.opacity };
      });
      const [a, b] = [luminance(colours.fg), luminance(colours.bg)].sort((x, y) => y - x);
      const ratio = ((a as number) + 0.05) / ((b as number) + 0.05);
      expect(colours.opacity).toBe('1');
      expect(
        ratio,
        `${theme}-${lang} hover=${hover}: ${colours.fg} on ${colours.bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
});
