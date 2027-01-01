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
import { byId, logRows } from '../support/logsData';
import { healthDeep, mockRelay, TOKEN, type MockData } from '../support/mockRelay';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; at?: string },
  logs: unknown[],
  extra: Partial<MockData> = {},
) {
  await prepare(page, o);
  const relay = await mockRelay(page, {
    health: healthDeep,
    logs,
    handle: (c) => {
      const m = /^\/admin\/v1\/logs\/(.+)$/.exec(c.path);
      if (m && c.method === 'GET') {
        const row = byId(logs, decodeURIComponent(m[1] as string));
        return row
          ? { status: 200, body: row }
          : { status: 404, body: { error: { type: 'not_found', message: 'gone' } } };
      }
      return undefined;
    },
    ...extra,
  });
  await page.goto('/');
  await connect(page, o.lang);
  await page.locator('.dash-keys, .fr-empty').first().waitFor();
  await page.evaluate((to) => (location.hash = to), o.at ?? '#/logs');
  await page.locator('.logs').waitFor();
  return relay;
}

/** The whole screen: the shell is sticky, so grow the viewport to the content first. */
async function shot(
  page: Page,
  name: string,
  o: { full?: boolean; height?: number } = {},
): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  await ready(page);
  const w = page.viewportSize()?.width ?? 1280;
  const h =
    o.height ?? (o.full ? await page.evaluate(() => document.documentElement.scrollHeight) : 900);
  await page.setViewportSize({ width: w, height: h });
  await ready(page); // the window settles after the resize
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

const rows20 = logRows(20);

test('shots: list of 20, detail beside it, and the full-width detail at 900', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width }, rows20);
    await page.locator('.log-row').first().waitFor();
    console.log(await shot(page, `logs-list-${theme}-${lang}-${width}`, { height: 1000 }));
    // 3 failures then served (shape index 2), at 1280 beside the list, at 900 alone
    const row = page.locator('.log-row[data-kind="fallback"]').nth(1);
    await row.click();
    await page.locator('.trace__step').first().waitFor();
    console.log(await shot(page, `logs-detail-${theme}-${lang}-${width}`, { full: true }));
  }
});

test('two panes follow the room left, not the window: assistant open at 1280', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en', width: 1280 }, rows20);
  await page.getByRole('button', { name: 'Open the assistant panel' }).click();
  await ready(page);
  await page.locator('.log-row').first().click();
  await page.locator('.trace__step').first().waitFor();
  await ready(page);
  const m = await page.evaluate(() => {
    const w = (sel: string) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      return el && el.offsetParent !== null ? Math.round(el.getBoundingClientRect().width) : 0;
    };
    return { root: w('.logs-root'), pane: w('.logs-pane'), side: w('.logs-side') };
  });
  // either both panes with a list of at least 560px, or the detail alone: never a squeezed list
  if (m.pane > 0) expect(m.pane).toBeGreaterThanOrEqual(560);
  else expect(m.side).toBeGreaterThan(0);
  console.log(JSON.stringify(m));
  console.log(await shot(page, 'logs-assistant-open-1280', { height: 1000 }));
});

test('the list box ends at its last row, with a detail open', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, rows20);
  await page.locator('.log-row[data-kind="failed"]').first().click();
  await page.locator('.trace__end').waitFor();
  await ready(page);
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: 1280, height: h });
  await ready(page);
  const gap = await page.evaluate(() => {
    const list = document.querySelector('.logs-list') as HTMLElement;
    const last = list.lastElementChild as HTMLElement;
    return Math.round(list.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom);
  });
  expect(gap).toBeLessThanOrEqual(2);
});

test('shots: all-failed detail, empty, 2000 rows', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, rows20, {});
  await page.locator('.log-row[data-kind="failed"]').first().click();
  await page.locator('.trace__end').waitFor();
  console.log(await shot(page, 'logs-detail-failed-light-en-1280', { full: true }));
  await open(page, { theme: 'light', lang: 'en' }, []);
  await page.locator('.fr-empty').waitFor();
  console.log(await shot(page, 'logs-empty-light-en-1280', { height: 700 }));
  await open(page, { theme: 'dark', lang: 'en' }, logRows(2000));
  // a window of the 2000, not all of them (the whole list is counted and has its height)
  await expect(page.locator('.logs-count')).toContainText('2,000');
  expect(await page.locator('.log-row').count()).toBeLessThanOrEqual(48);
  console.log(await shot(page, 'logs-2000-dark-en-1280', { height: 1000 }));
});

for (const theme of ['light', 'dark'] as const) {
  for (const lang of ['en', 'ja'] as const) {
    test(`list and detail have no axe violations (${theme}/${lang})`, async ({ page }) => {
      await open(page, { theme, lang }, rows20);
      await page.locator('.log-row').first().waitFor();
      expect(await axe(page)).toEqual([]);
      await page.locator('.log-row[data-kind="failed"]').first().click();
      await page.locator('.trace__end').waitFor();
      expect(await axe(page)).toEqual([]);
      expect(await violations(page)).toEqual([]);
    });
  }
}

for (const width of [900, 1280, 1600]) {
  for (const lang of ['en', 'ja'] as const) {
    test(`nothing overflows or overlaps at ${width}px (${lang}), list and detail`, async ({
      page,
    }) => {
      await open(page, { theme: 'light', lang, width }, rows20);
      const measure = async () => {
        await ready(page);
        return page.evaluate(() => {
          const root = document.documentElement;
          const main = document.querySelector('.app-main') as HTMLElement;
          const visible = [
            ...document.querySelectorAll<HTMLElement>('.log-row, .trace__step, .logs-fact'),
          ].filter((e) => e.offsetParent !== null);
          const clipped = visible.filter((e) => e.scrollWidth > e.clientWidth + 1).length;
          const boxes = [...document.querySelectorAll('.log-row')].map((r) =>
            r.getBoundingClientRect(),
          );
          let overlap = 0;
          for (let i = 1; i < boxes.length; i++)
            if ((boxes[i] as DOMRect).top < (boxes[i - 1] as DOMRect).bottom - 0.5) overlap++;
          return {
            page: root.scrollWidth - root.clientWidth,
            main: main.scrollWidth - main.clientWidth,
            clipped,
            overlap,
          };
        });
      };
      expect(await measure()).toEqual({ page: 0, main: 0, clipped: 0, overlap: 0 });
      await page.locator('.log-row[data-kind="fallback"]').nth(1).click();
      await page.locator('.trace__step').first().waitFor();
      expect(await measure()).toEqual({ page: 0, main: 0, clipped: 0, overlap: 0 });
    });
  }
}

test('a live request waits behind a button while reading, and the tail never claims to be live when down', async ({
  page,
}) => {
  const relay = await open(page, { theme: 'light', lang: 'en' }, logRows(120));
  await page.locator('.log-row').first().waitFor();
  const ev = (id: string) => ({
    seq: 9,
    ts: new Date().toISOString(),
    type: 'request.completed',
    data: {
      ...(logRows(1)[0] as object),
      id,
      route: `fresh-${id}`,
      received_at: new Date().toISOString(),
    },
  });
  relay.emit(ev('a1'));
  await expect(page.locator('.log-row').first()).toContainText('fresh-a1');
  await page.evaluate(() => window.scrollTo(0, 800));
  await expect(page.locator('.logs-live__state')).toContainText('Paused while you read');
  const firstBefore = await page.locator('.log-row').first().textContent();
  relay.emit(ev('a2'));
  const btn = page.getByRole('button', { name: 'Show new requests (1)' });
  await expect(btn).toBeVisible();
  expect(await page.locator('.log-row').first().textContent()).toBe(firstBefore);
  await expect(page.locator('.logs-live__state')).toContainText('Paused while you read');
  await btn.click();
  await expect(page.locator('.log-row').first()).toContainText('fresh-a2');
  await relay.down();
  await expect(page.locator('.logs-live__state')).toContainText('Not live');
  await expect(page.locator('.logs-live__state')).not.toContainText(/^Live/);
  expect(
    Number(((await page.locator('.logs-count').textContent()) ?? '').replace(/\D/g, '')),
  ).toBeGreaterThan(100);
  const d = diagnostics(page, [TOKEN], { relayWasDown: true });
  expect(d.leaked).toEqual([]);
});

test('keyboard: arrows walk the list, Enter opens, Escape returns focus to the row', async ({
  page,
}) => {
  await open(page, { theme: 'light', lang: 'en' }, rows20);
  await page.locator('.log-row[tabindex="0"]').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.log-row').nth(2)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Request details' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.log-row').nth(2)).toBeFocused();
  const outline = await page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement as Element);
    return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
  });
  expect(outline).toEqual({ style: 'solid', width: 2 });
});

test('a deep link opens the detail, and no secret is on the page', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en', at: '#/logs/req_00003' }, rows20);
  await expect(page.getByRole('heading', { name: 'Request details' })).toBeVisible();
  const text = await page.locator('body').innerText();
  expect(text).not.toContain(TOKEN);
  expect(page.url()).not.toContain(TOKEN);
  expect(diagnostics(page, [TOKEN]).leaked).toEqual([]);
});
