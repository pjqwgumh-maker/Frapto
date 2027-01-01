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
import { keysApi, mixedKeys, SECRET, type KeyRecord } from '../support/keysData';
import { healthDeep, mockRelay, TOKEN } from '../support/mockRelay';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
  keys: KeyRecord[] = mixedKeys(),
  probe?: unknown,
) {
  const api = keysApi(keys, probe === undefined ? {} : { probe });
  await page.goto('about:blank'); // a hash-only change would keep the old session
  await prepare(page, o);
  const relay = await mockRelay(page, { health: healthDeep, logs: [], ...api.data });
  await page.goto('/#/keys');
  await connect(page, o.lang);
  await page.locator('.keys-row, .fr-empty').first().waitFor();
  return { relay, api };
}

/** Whole screen: grow the viewport to the content (the shell is sticky). */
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

async function shotView(page: Page, name: string): Promise<string> {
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

const L = (lang: Lang) =>
  lang === 'ja'
    ? {
        add: 'キーを追加する',
        name: '名前',
        value: 'キーの値',
        save: 'キーを保存して接続を確かめる',
        replace: 'キーを置き換えて接続を確かめる',
      }
    : {
        add: 'Add a key',
        name: 'Name',
        value: 'Key value',
        save: 'Save key and check connection',
        replace: 'Replace key and check connection',
      };

test('shots: empty, and nine keys in every state', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, []);
  console.log(await shotAll(page, 'keys-empty-light-en-1280'));
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    console.log(await shotAll(page, `keys-list-${theme}-${lang}-${width}`));
  }
});

test('shots: test results beside their keys', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Check connection for groq-main' }).click();
  await page.getByRole('button', { name: 'Check connection for openai-old' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Reachable' })).toHaveCount(2);
  console.log(await shotAll(page, 'keys-tested-light-en-1280'));
});

test('shots: add dialog before, after a refusal, and on replace', async ({ page }) => {
  for (const [theme, lang] of [
    ['light', 'en'],
    ['dark', 'ja'],
  ] as const) {
    const t = L(lang);
    await open(page, { theme, lang });
    await page.getByRole('button', { name: t.add }).first().click();
    await page.getByRole('dialog').getByLabel(t.name, { exact: true }).fill('new-key');
    await page.getByRole('dialog').getByLabel(t.value, { exact: true }).fill(SECRET);
    // the value is masked in the field itself
    expect(
      await page.getByRole('dialog').getByLabel(t.value, { exact: true }).getAttribute('type'),
    ).toBe('password');
    console.log(await shotView(page, `keys-dialog-typed-${theme}-${lang}`));
    await page.getByRole('dialog').getByLabel(t.name, { exact: true }).fill('bad');
    await page.getByRole('button', { name: t.save }).click();
    await page.getByRole('alert').first().waitFor();
    await expect(page.getByRole('dialog').getByLabel(t.value, { exact: true })).toHaveValue('');
    console.log(await shotView(page, `keys-dialog-refused-${theme}-${lang}`));
    await page.getByRole('dialog').getByLabel(t.name, { exact: true }).fill('groq-main');
    await page.getByRole('dialog').getByLabel(t.value, { exact: true }).fill(SECRET);
    await page.getByRole('button', { name: t.save }).click();
    await page.getByRole('button', { name: t.replace }).waitFor();
    console.log(await shotView(page, `keys-dialog-exists-${theme}-${lang}`));
  }
});

test('shots: saved and checked, with the file-backend notice', async ({ page }) => {
  const { api } = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Add a key' }).first().click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill('brand-new');
  await page.getByRole('dialog').getByLabel('Key value', { exact: true }).fill(SECRET);
  await page.getByRole('button', { name: 'Save key and check connection' }).click();
  await page.getByText('Saved as brand-new').waitFor();
  await page.getByText('Reachable').waitFor();
  console.log(await shotView(page, 'keys-dialog-saved-light-en'));
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('listitem', { name: 'brand-new' })).toBeVisible();
  // the mock holds the value only to derive its tail; the page must not
  expect(api.keys.find((k) => k.name === 'brand-new')?.masked).toBe('…c8e0');
});

test('the value is in the request body and nowhere on the page, on every path', async ({
  page,
}) => {
  const { api } = await open(page, { theme: 'light', lang: 'en' });
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/keys')) sent.push(r.postData() ?? '');
    expect(r.url()).not.toContain(SECRET); // never in a URL
  });
  const dlg = page.getByRole('dialog');
  const field = (label: string) => dlg.getByLabel(label, { exact: true });
  const submit = dlg.getByRole('button', { name: /^(Save|Replace) key and check connection$/ });
  async function check() {
    await page.waitForTimeout(200);
    const html = await page.content();
    const inputs = await page.$$eval('input', (els) =>
      els.map((e) => (e as HTMLInputElement).value),
    );
    expect(html).not.toContain(SECRET);
    expect(inputs.join('|')).not.toContain(SECRET);
  }
  async function attempt(name: string) {
    await page.getByRole('button', { name: 'Add a key' }).first().click();
    await field('Name').fill(name);
    await field('Key value').fill(SECRET);
    await submit.click();
  }
  async function reopenIsEmpty() {
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Add a key' }).first().click();
    await expect(field('Key value')).toHaveValue('');
    await expect(field('Name')).toHaveValue('');
    await page.keyboard.press('Escape');
  }

  // refused (400), keychain timeout (504)
  for (const name of ['bad', 'slow']) {
    await attempt(name);
    await expect(dlg.getByRole('alert').or(dlg.getByRole('status'))).toBeVisible();
    await expect(field('Key value')).toHaveValue('');
    await check();
    await reopenIsEmpty();
  }
  // already exists (409): the field was wiped, so the value is typed again to replace
  await attempt('groq-main');
  await dlg.getByRole('button', { name: 'Replace key and check connection' }).waitFor();
  await expect(field('Key value')).toHaveValue('');
  await check();
  await field('Key value').fill(SECRET);
  await submit.click();
  await expect(dlg.getByText('Saved as groq-main')).toBeVisible();
  await check();
  await reopenIsEmpty();
  // plain success
  await attempt('fresh');
  await expect(dlg.getByText('Saved as fresh')).toBeVisible();
  await check();
  await page.keyboard.press('Escape');
  await check();
  expect(sent).toHaveLength(5);
  expect(sent[3]).toContain('"replace":true');
  expect(sent.every((b) => b.includes(SECRET))).toBe(true); // it did go in the body
  expect(JSON.stringify(api.keys)).not.toContain(SECRET);
  await page.reload();
  const d = diagnostics(page, [SECRET, TOKEN], { relayWasDown: false });
  expect(d.leaked).toEqual([]);
  expect(
    await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage })),
  ).not.toContain(SECRET);
});

for (const theme of ['light', 'dark'] as const) {
  for (const lang of ['en', 'ja'] as const) {
    test(`list and dialogs have no axe violations (${theme}/${lang})`, async ({ page }) => {
      const t = L(lang);
      await open(page, { theme, lang });
      expect(await axe(page)).toEqual([]);
      await page.getByRole('button', { name: t.add }).first().click();
      await page.getByRole('dialog').getByLabel(t.name, { exact: true }).fill('bad');
      await page.getByRole('dialog').getByLabel(t.value, { exact: true }).fill(SECRET);
      await page.getByRole('button', { name: t.save }).click();
      await page.getByRole('alert').first().waitFor();
      expect(await axe(page)).toEqual([]);
      await page.keyboard.press('Escape');
      expect(await violations(page)).toEqual([]);
    });
  }
}

for (const width of [900, 1280, 1600]) {
  test(`no horizontal scroll or overflow at ${width}px`, async ({ page }) => {
    await open(page, { theme: 'light', lang: 'ja', width });
    const m = await page.evaluate(() => {
      const root = document.documentElement;
      const main = document.querySelector('.app-main') as HTMLElement;
      const rows = [...document.querySelectorAll('.keys-row')] as HTMLElement[];
      let overlap = 0;
      for (let i = 1; i < rows.length; i++)
        if (
          rows[i]!.getBoundingClientRect().top <
          rows[i - 1]!.getBoundingClientRect().bottom - 0.5
        )
          overlap++;
      const clipped = [...document.querySelectorAll('.keys-row *')].filter(
        (e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible',
      ).length;
      const outside = rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length;
      return {
        page: root.scrollWidth - root.clientWidth,
        main: main.scrollWidth - main.clientWidth,
        overlap,
        clipped,
        outside,
      };
    });
    expect(m).toEqual({ page: 0, main: 0, overlap: 0, clipped: 0, outside: 0 });
  });
}

test('delete asks first, names the providers when the key is in use, and works for a free key', async ({
  page,
}) => {
  const { api } = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Delete key groq-main' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete key' }).click();
  await expect(page.getByRole('alert')).toContainText('Still used by: groq');
  console.log(await shotView(page, 'keys-delete-inuse-light-en'));
  await page.getByRole('button', { name: 'Keep key' }).click();
  await page.getByRole('button', { name: 'Delete key spare-key' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete key' }).click();
  await expect(page.getByRole('listitem', { name: 'spare-key' })).toHaveCount(0);
  expect(api.keys.some((k) => k.name === 'spare-key')).toBe(false);
});

test('env and file keys cannot be deleted from here', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  const env = page.getByRole('listitem', { name: 'GROQ_API_KEY' });
  await expect(env.getByRole('button', { name: /Delete key/ })).toHaveCount(0);
  await expect(env).toContainText('Relay did not store this key');
});

test('while Relay is away the keys stay readable and nothing can be changed', async ({ page }) => {
  const { relay } = await open(page, { theme: 'light', lang: 'en' });
  await relay.down();
  await page
    .locator('.fr-banner')
    .getByText('The connection to Relay was lost.')
    .waitFor({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Disable key groq-main' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Add a key' }).first()).toBeDisabled();
  await expect(page.getByRole('listitem', { name: 'groq-main' })).toBeVisible();
});
