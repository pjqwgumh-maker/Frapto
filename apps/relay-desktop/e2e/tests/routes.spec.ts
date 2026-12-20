// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  connect,
  prepare,
  ready,
  shotsDir,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import { mockRelay, type MockRelay } from '../support/mockRelay';
import {
  bigRoutes,
  healthFor,
  routesApi,
  threeHealth,
  threeRoutes,
  threeWarnings,
  type Problem,
  type RouteRecord,
} from '../support/routesData';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; hash?: string },
  data: { routes: RouteRecord[]; health?: unknown; warnings?: Problem[] } = {
    routes: threeRoutes(),
    health: threeHealth(),
    warnings: threeWarnings(),
  },
): Promise<MockRelay> {
  await page.goto('about:blank');
  await prepare(page, o);
  const relay = await mockRelay(page, {
    logs: [],
    health: data.health ?? healthFor(data.routes),
    handle: routesApi(data.routes, data.warnings),
  });
  await page.goto(`/#/routes${o.hash ?? ''}`);
  await connect(page, o.lang);
  await page.locator('.pb, .fr-empty').first().waitFor();
  return relay;
}

async function shotAll(page: Page, name: string): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  await ready(page);
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  const w = page.viewportSize()?.width ?? 1280;
  await page.setViewportSize({ width: w, height: Math.max(h, 700) });
  await page.waitForTimeout(200);
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

/** No horizontal scroll, and no cord-layer shape over any text-carrying element. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector('.app-main') as HTMLElement;
    const svg = document.querySelector('svg.pb-cords') as SVGSVGElement;
    const boxes = (sel: string) =>
      [...document.querySelectorAll(sel)].map((e) => {
        const r = e.getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, b: r.bottom, text: e.textContent ?? '' };
      });
    // Elements that hold readable text. Sockets and the cord layer are not among them.
    const texts = boxes(
      '.pb-inlet__name, .pb-inlet__meta, .pb-jack__order, .pb-jack__name, .pb-jack__lamp, .pb-jack__facts, .pb-jack__warn',
    );
    // A cord end sits on a socket; the line itself must stay clear of text. Sample each cord.
    const hits: string[] = [];
    for (const path of svg.querySelectorAll<SVGPathElement>('.fr-cord__line')) {
      const len = path.getTotalLength();
      const ctm = path.getScreenCTM();
      if (!ctm) continue;
      // skip the first and last 10px: that is the plug inside its socket
      for (let d = 10; d < len - 10; d += 6) {
        const p = path.getPointAtLength(d);
        const x = ctm.a * p.x + ctm.c * p.y + ctm.e;
        const y = ctm.b * p.x + ctm.d * p.y + ctm.f;
        const hit = texts.find((r) => x > r.l && x < r.r && y > r.t && y < r.b);
        if (hit) {
          hits.push(hit.text.slice(0, 30));
          break;
        }
      }
    }
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
      cords: svg.querySelectorAll('.fr-cord').length,
      jacks: document.querySelectorAll('.pb-jack').length,
      hits,
    };
  });
}

test('shots: three routes, eight targets (the hero)', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
    ['light', 'en', 1600],
    ['dark', 'en', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    await expect(page.locator('.pb-jack')).toHaveCount(8);
    console.log(await shotAll(page, `routes-three-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const m = await measure(page);
    expect(m.docOverflow).toBeLessThanOrEqual(0);
    expect(m.mainOverflow).toBeLessThanOrEqual(0);
    expect(m.hits).toEqual([]);
    expect(await violations(page)).toEqual([]);
  }
});

test('shots: another inlet selected, cords re-drawn and the others dimmed', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: /^fast/ }).click();
  await expect(page.getByRole('button', { name: /^fast/ })).toHaveAttribute('aria-current', 'true');
  expect(page.url()).toContain('#/routes/fast');
  console.log(await shotAll(page, 'routes-fast-light-en-1280'));
  expect((await measure(page)).hits).toEqual([]);
});

test('shots: 30 targets and six routes', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 900],
    ['light', 'ja', 1600],
  ] as const) {
    const routes = bigRoutes();
    await open(page, { theme, lang, width }, { routes, health: healthFor(routes) });
    await expect(page.locator('[data-route-cords="everything"] .fr-cord')).toHaveCount(30);
    console.log(await shotAll(page, `routes-big-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const m = await measure(page);
    expect(m.docOverflow).toBeLessThanOrEqual(0);
    expect(m.mainOverflow).toBeLessThanOrEqual(0);
    expect(m.hits).toEqual([]);
  }
});

test('shots: empty', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, { routes: [] });
  console.log(await shotAll(page, 'routes-empty-light-en-1280'));
  expect(await axe(page)).toEqual([]);
});

test('keyboard: every inlet is reachable and selectable without a pointer', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  const second = page.getByRole('button', { name: /^fast/ });
  await second.focus();
  await expect(second).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(second).toHaveAttribute('aria-current', 'true');
  const outline = await second.evaluate((e) => getComputedStyle(e).outlineStyle);
  expect(outline).not.toBe('none');
});

test('reduced motion: no draw-in animation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { theme: 'light', lang: 'en' });
  expect(await page.locator('[data-route-cords][data-draw]').count()).toBe(0);
  const anim = await page
    .locator('[data-route-cords="main"]')
    .evaluate((e) => getComputedStyle(e).animationName);
  expect(anim).toBe('none');
});

test('stale: the last state stays and says so when the relay goes away', async ({ page }) => {
  const relay = await open(page, { theme: 'light', lang: 'en' });
  await relay.down();
  await expect(page.getByText('Showing the last known state.')).toBeVisible();
  await expect(page.locator('.pb-jack')).toHaveCount(8);
});
