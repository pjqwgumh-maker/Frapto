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
import { mockRelay } from '../support/mockRelay';
import {
  routesEditApi,
  threeHealth,
  threeRoutes,
  threeWarnings,
  type EditableRoutes,
  type RouteRecord,
} from '../support/routesData';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; height?: number; hash?: string },
  initial: RouteRecord[] = threeRoutes(),
): Promise<EditableRoutes> {
  await page.goto('about:blank');
  await prepare(page, o);
  const api = routesEditApi(initial, threeWarnings());
  await mockRelay(page, {
    logs: [],
    health: threeHealth(),
    handle: api.handle,
  });
  await page.goto(`/#/routes${o.hash ?? ''}`);
  await connect(page, o.lang);
  await page.locator('.pb, .fr-empty').first().waitFor();
  return api;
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

/** A screenshot that leaves the viewport alone: dnd-kit cancels a drag on resize. */
async function shotNow(page: Page, name: string): Promise<string> {
  mkdirSync(shotsDir, { recursive: true });
  await ready(page);
  const path = join(shotsDir, `${name}.png`);
  await page.screenshot({ path });
  return path;
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

const names = (page: Page) =>
  page.locator('.pb-jacks').first().locator('.pb-jack__name').allTextContents();
const grip = (page: Page, id: string) =>
  page.locator(`.pb-jack[data-sid="${id}"] [data-act="grip"]`);

/** No horizontal scroll, and no two target rows overlapping. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector('.app-main') as HTMLElement;
    const rows = [...document.querySelectorAll('.pb-jacks')]
      .flatMap((ol) => [...ol.querySelectorAll('.pb-jack')])
      .map((e) => e.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i]!;
        const b = rows[j]!;
        if (a.top < b.bottom - 1 && b.top < a.bottom - 1 && a.left < b.right && b.left < a.right) {
          overlaps++;
        }
      }
    }
    const tools = [...document.querySelectorAll('.pb-jack__tools')].map((t) => {
      const row = t.closest('.pb-jack')!.getBoundingClientRect();
      const r = t.getBoundingClientRect();
      return r.right <= row.right + 0.5 && r.left >= row.left - 0.5;
    });
    return {
      docOverflow: doc.scrollWidth - doc.clientWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
      overlaps,
      toolsInside: tools.every(Boolean),
    };
  });
}

test('shots: editing at rest, keyboard lift, pointer drag, unsaved bar', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    await expect(page.locator('.pb-jack[data-editable="true"]')).toHaveCount(4);
    console.log(await shotAll(page, `routes-edit-rest-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const m = await measure(page);
    expect(m.docOverflow).toBeLessThanOrEqual(0);
    expect(m.mainOverflow).toBeLessThanOrEqual(0);
    expect(m.overlaps).toBe(0);
    expect(m.toolsInside).toBe(true);
  }
});

test('keyboard: Space, arrow, Space moves a target, and the bar says unsaved', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en', height: 1000 });
  const first = grip(page, 'groq/llama-3.3-70b-versatile');
  await first.focus();
  // A key press, so the browser treats the focus as keyboard focus and shows the ring.
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  expect(await first.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Space');
  // dnd-kit measures the rows after the lift; arrows pressed earlier are lost under load.
  await expect(page.locator('.pb-jack[data-dragging="true"]')).toHaveCount(1);
  await page.waitForTimeout(150);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(150);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(150);
  console.log(await shotNow(page, 'routes-edit-lifted-light-en-1280'));
  await page.keyboard.press('Space');
  await expect
    .poll(() => names(page))
    .toEqual([
      'gemini/gemini-2.0-flash',
      'claude/claude-haiku-4',
      'groq/llama-3.3-70b-versatile',
      'local/qwen2.5-coder',
    ]);
  await expect(page.getByText(/Unsaved changes/)).toBeVisible();
  await expect(first).toBeFocused();
  console.log(await shotAll(page, 'routes-edit-dirty-light-en-1280'));
  expect(await axe(page)).toEqual([]);
});

test('keyboard: Escape puts the target back', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  const before = await names(page);
  await grip(page, 'gemini/gemini-2.0-flash').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  expect(await names(page)).toEqual(before);
  await expect(page.getByText('No unsaved changes')).toBeVisible();
});

test('pointer: dragging a target by its handle reorders, cords and numbers follow', async ({
  page,
}) => {
  await open(page, { theme: 'dark', lang: 'ja', height: 1000 });
  const handle = grip(page, 'local/qwen2.5-coder');
  const box = (await handle.boundingBox())!;
  const top = (await page
    .locator('.pb-jack[data-sid="groq/llama-3.3-70b-versatile"]')
    .boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y - 60, { steps: 6 });
  await page.mouse.move(box.x + box.width / 2, top.y + 4, { steps: 8 });
  await expect(page.locator('.pb-jack[data-dragging="true"]')).toHaveCount(1);
  console.log(await shotNow(page, 'routes-edit-drag-dark-ja-1280'));
  await page.mouse.up();
  await expect.poll(async () => (await names(page))[0]).toBe('local/qwen2.5-coder');
  await expect
    .poll(() => page.locator('[data-route-cords="main"] .pb-tag text').allTextContents())
    .toEqual(['1', '2', '3', '4']);
});

test('save sends the ETag it read; the new order is kept', async ({ page }) => {
  const api = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Move groq/llama-3.3-70b-versatile one down' }).click();
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(page.getByText(/Saved\. Relay uses this order/)).toBeVisible();
  expect(api.writes).toHaveLength(1);
  expect(api.writes[0]!.ifMatch).toBe('"c1"');
  expect((api.routes()[0]!.targets[0] as { model: string }).model).toBe('gemini/gemini-2.0-flash');
});

test('412: nothing is overwritten; the two versions side by side; keep mine saves over the newest', async ({
  page,
}) => {
  for (const [theme, lang, width] of [
    ['dark', 'ja', 900],
    ['light', 'en', 1280],
  ] as const) {
    const api = await open(page, { theme, lang, width });
    const down = lang === 'ja' ? /を 1 つ下へ$/ : /one down$/;
    await page.getByRole('button', { name: down }).first().click();
    await expect(
      page.getByText(lang === 'ja' ? /未保存の変更があります/ : /Unsaved changes/),
    ).toBeVisible();
    // Another window reorders the same route first.
    const theirs = threeRoutes();
    theirs[0]!.targets.reverse();
    api.change(theirs);
    await page.getByRole('button', { name: lang === 'ja' ? '保存' : 'Save route order' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect(api.writes).toHaveLength(0);
    console.log(await shotAll(page, `routes-conflict-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const dw = await dialog.evaluate((e) => e.scrollWidth - e.clientWidth);
    expect(dw).toBeLessThanOrEqual(0);
    expect(await violations(page)).toEqual([]);
    if (theme === 'light') {
      await dialog.getByRole('button', { name: /^Save my changes on the server version/ }).click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => api.writes.length).toBe(1);
      expect(api.writes[0]!.ifMatch).toBe('"c2"');
    }
  }
});

test('412: use the server version drops the draft', async ({ page }) => {
  const api = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Move groq/llama-3.3-70b-versatile one down' }).click();
  await expect(page.getByText(/Unsaved changes/)).toBeVisible();
  const theirs = threeRoutes();
  theirs[0]!.targets.reverse();
  api.change(theirs);
  await page.getByRole('button', { name: 'Save route order' }).click();
  await page.getByRole('button', { name: 'Use the server version' }).click();
  await expect.poll(async () => (await names(page))[0]).toBe('local/qwen2.5-coder');
  expect(api.writes).toHaveLength(0);
  await expect(page.getByText('No unsaved changes')).toBeVisible();
});

test('422: Relay refusal is shown on the target row', async ({ page }) => {
  const api = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Move groq/llama-3.3-70b-versatile one down' }).click();
  api.failNextPut(422, {
    error: {
      type: 'invalid_config',
      message: 'invalid',
      problems: [
        { path: 'routes[0].targets[1]', message: 'unknown provider "groq"' },
        { path: 'defaults.chat', message: 'unknown route "chat"' },
      ],
    },
  });
  await page.getByRole('button', { name: 'Save route order' }).click();
  const row = page.locator('.pb-jack[data-invalid="true"]');
  await expect(row).toContainText('unknown provider "groq"');
  console.log(await shotAll(page, 'routes-edit-422-light-en-1280'));
  expect(await axe(page)).toEqual([]);
  expect((await measure(page)).overlaps).toBe(0);
});

test('leaving with unsaved changes asks, and Keep editing stays', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Move groq/llama-3.3-70b-versatile one down' }).click();
  await page.getByRole('button', { name: /^fast/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Leave without saving?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Keep editing' }).click();
  expect(page.url()).toContain('#/routes');
  expect(page.url()).not.toContain('fast');
  await page.getByRole('link', { name: /Providers/ }).click();
  await expect(page.getByRole('dialog', { name: 'Leave without saving?' })).toBeVisible();
});

test('add target and create route dialogs', async ({ page }) => {
  const api = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Add target' }).click();
  const add = page.getByRole('dialog', { name: /Add a target to main/ });
  await add.getByLabel('Provider').selectOption('groq');
  await add.getByLabel('Model').fill('gemma2-9b-it');
  console.log(await shotAll(page, 'routes-add-light-en-1280'));
  expect(await axe(page)).toEqual([]);
  await add.getByRole('button', { name: 'Add as last target' }).click();
  await expect.poll(async () => (await names(page)).at(-1)).toBe('groq/gemma2-9b-it');
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(page.getByText(/Saved\./)).toBeVisible();
  expect(api.writes).toHaveLength(1);

  await page.getByRole('button', { name: 'Create route' }).first().click();
  const create = page.getByRole('dialog', { name: 'Create a route' });
  await create.getByLabel('Route name').fill('-bad');
  await create.getByRole('button', { name: 'Create route' }).click();
  await expect(create.getByText(/starting with a letter or digit/)).toBeVisible();
  console.log(await shotAll(page, 'routes-create-light-en-1280'));
  expect(await axe(page)).toEqual([]);
  expect(api.writes).toHaveLength(1);
  expect(await violations(page)).toEqual([]);
});

test('delete: in_use names the defaults and aliases', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en', hash: '/fast' });
  await page.getByRole('button', { name: 'Delete route' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete fast?' });
  await dialog.getByRole('button', { name: 'Delete route' }).click();
  await expect(dialog.getByText('Default for: chat')).toBeVisible();
  await expect(dialog.getByText('Aliases: gpt-4o-mini')).toBeVisible();
  console.log(await shotAll(page, 'routes-delete-inuse-light-en-1280'));
  expect(await axe(page)).toEqual([]);
});

test('reduced motion: jacks do not glide', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Move groq/llama-3.3-70b-versatile one down' }).click();
  const t = await page
    .locator('.pb-jack[data-editable="true"]')
    .first()
    .evaluate((e) => getComputedStyle(e).transitionDuration);
  expect(['0s', '']).toContain(t.split(',')[0]);
});
