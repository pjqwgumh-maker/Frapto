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
import { keysApi, mixedKeys } from '../support/keysData';
import { TOKEN, mockRelay } from '../support/mockRelay';
import {
  manyProviders,
  probeFail,
  providersApi,
  type ProviderRecord,
  type ProvidersStore,
} from '../support/providersData';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
  providers: ProviderRecord[] = manyProviders(),
): Promise<ProvidersStore> {
  const keys = keysApi(mixedKeys());
  const api = providersApi(providers, keys.data.handle!);
  await page.goto('about:blank');
  await prepare(page, o);
  await mockRelay(page, { logs: [], ...api.data });
  await page.goto('/#/providers');
  await connect(page, o.lang);
  await page.locator('.providers-row, .fr-empty').first().waitFor();
  return api;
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
        add: 'プロバイダーを追加',
        save: 'プロバイダーを保存して接続を確かめる',
        name: '名前',
        type: '種類',
        address: /アドレス/,
        pick: 'このプロバイダーにキーを追加',
        keep: '自分の変更でもう一度保存',
      }
    : {
        add: 'Add a provider',
        save: 'Save provider and check connection',
        name: 'Name',
        type: 'Type',
        address: /Address/,
        pick: 'Add a key to this provider',
        keep: 'Save my change again',
      };

test('shots: empty, and twelve providers in four groups', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' }, []);
  console.log(await shotAll(page, 'providers-empty-light-en-1280'));
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    console.log(await shotAll(page, `providers-list-${theme}-${lang}-${width}`));
  }
});

test('no providers (ja, 900): one primary action, no overflow', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'ja', width: 900 }, []);
  const primary = page.locator('main button[data-variant="primary"]');
  await expect(primary).toHaveCount(1);
  await expect(primary).toHaveText('最初のプロバイダーを追加');
  await expect(page.locator('main').getByRole('button')).toHaveCount(1);
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  );
  expect(fits).toBe(true);
  console.log(await shotAll(page, 'providers-empty-light-ja-900'));
});

test('shots: the form changes with the type', async ({ page }) => {
  for (const [theme, lang, type] of [
    ['light', 'en', 'openai-compat'],
    ['light', 'en', 'anthropic'],
    ['light', 'en', 'gemini'],
    ['dark', 'ja', 'openai-compat'],
  ] as const) {
    const t = L(lang);
    await open(page, { theme, lang });
    await page.getByRole('button', { name: t.add }).first().click();
    await page.getByLabel(t.type, { exact: true }).selectOption(type);
    await page.getByLabel(t.name, { exact: true }).fill('new-provider');
    const pick = page.getByLabel(t.pick);
    await pick.selectOption({ label: 'groq-main' });
    await pick.selectOption({ label: 'gemini-free-1' });
    console.log(await shotAll(page, `providers-form-${type}-${theme}-${lang}`));
  }
});

test('shots: saved and checked (ok, auth, rate limited)', async ({ page }) => {
  for (const [name, cls] of [
    ['ok', ''],
    ['auth', 'auth'],
    ['rate', 'rate_limited'],
  ] as const) {
    const api = await open(page, { theme: 'light', lang: 'en' });
    if (cls) api.probes['fresh'] = probeFail(cls);
    await page.getByRole('button', { name: 'Add a provider' }).first().click();
    await page.getByLabel('Name', { exact: true }).fill('fresh');
    await page.getByLabel(/Address/).fill('https://api.fresh.example/v1');
    await page.getByLabel('Add a key to this provider').selectOption({ label: 'groq-main' });
    await page.getByRole('button', { name: 'Save provider and check connection' }).click();
    await page.getByText('Saved fresh.').waitFor();
    await page.getByRole('status').filter({ hasText: /ms/ }).first().waitFor();
    console.log(await shotAll(page, `providers-saved-${name}-light-en`));
  }
  // dark / ja failure
  const api = await open(page, { theme: 'dark', lang: 'ja' });
  api.probes['fresh'] = probeFail('auth');
  await page.getByRole('button', { name: 'プロバイダーを追加' }).first().click();
  await page.getByLabel('名前', { exact: true }).fill('fresh');
  await page.getByLabel(/アドレス/).fill('https://api.fresh.example/v1');
  await page.getByRole('button', { name: 'プロバイダーを保存して接続を確かめる' }).click();
  await page.getByText('fresh を保存しました。').waitFor();
  await page.getByRole('status').filter({ hasText: /ms/ }).first().waitFor();
  console.log(await shotAll(page, 'providers-saved-auth-dark-ja'));
});

test('shots: the conflict dialog, side by side', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 900],
  ] as const) {
    const t = L(lang);
    const api = await open(page, { theme, lang, width });
    api.conflictWith = { base_url: 'https://changed-by-someone-else.example/v1' };
    await page.getByRole('button', { name: /groq を編集|Edit groq$/ }).click();
    const addr = page.getByLabel(t.address);
    await addr.fill('https://my-edit.example/v1');
    await page.getByRole('button', { name: t.save }).click();
    await page.getByRole('dialog').waitFor();
    console.log(await shotView(page, `providers-conflict-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    await page.getByRole('button', { name: t.keep }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    expect(api.providers.find((p) => p.id === 'groq')?.base_url).toBe('https://my-edit.example/v1');
  }
});

test('delete: in_use names routes and aliases; a free provider goes', async ({ page }) => {
  const api = await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Delete groq' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete provider' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'Routes: fast, long-route-name-for-the-eu-team',
  );
  await expect(page.getByRole('alert')).toContainText('Aliases: smart');
  console.log(await shotView(page, 'providers-delete-inuse-light-en'));
  await page.getByRole('button', { name: 'Keep provider' }).click();
  await page.getByRole('button', { name: 'Delete local' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete provider' }).click();
  await expect(page.getByRole('listitem', { name: 'local', exact: true })).toHaveCount(0);
  expect(api.providers.some((p) => p.id === 'local')).toBe(false);
});

test('the form takes no key value and the connection token is nowhere in the page, URL or storage', async ({
  page,
}) => {
  await open(page, { theme: 'light', lang: 'en' });
  await page.getByRole('button', { name: 'Add a provider' }).first().click();
  // every control on the form: none is a secret-shaped input
  expect(await page.locator('input[type=password]').count()).toBe(0);
  for (const input of await page.locator('form input').all()) {
    expect(await input.getAttribute('type')).not.toBe('password');
  }
  expect(await page.content()).not.toContain(TOKEN);
  expect(await page.evaluate(() => document.body.innerText)).not.toContain(TOKEN);
  expect(page.url()).not.toContain(TOKEN);
  const stored = await page.evaluate(() =>
    JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie]),
  );
  expect(stored).not.toContain(TOKEN);
});

for (const theme of ['light', 'dark'] as const) {
  for (const lang of ['en', 'ja'] as const) {
    test(`list and form have no axe violations (${theme}/${lang})`, async ({ page }) => {
      const t = L(lang);
      await open(page, { theme, lang });
      expect(await axe(page)).toEqual([]);
      await page.getByRole('button', { name: t.add }).first().click();
      await page.getByLabel(t.name, { exact: true }).fill('fresh');
      await page.getByLabel(t.address).fill('https://api.fresh.example/v1');
      await page.getByLabel(t.pick).selectOption({ label: 'groq-main' });
      await page.getByRole('button', { name: t.save }).click();
      await page.getByRole('status').filter({ hasText: /ms/ }).first().waitFor();
      expect(await axe(page)).toEqual([]);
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
      const rows = [...document.querySelectorAll('.providers-row')] as HTMLElement[];
      let overlap = 0;
      for (let i = 1; i < rows.length; i++)
        if (
          rows[i]!.getBoundingClientRect().top <
          rows[i - 1]!.getBoundingClientRect().bottom - 0.5
        )
          overlap++;
      const outside = rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length;
      return {
        page: root.scrollWidth - root.clientWidth,
        main: main.scrollWidth - main.clientWidth,
        overlap,
        outside,
      };
    });
    expect(m).toEqual({ page: 0, main: 0, overlap: 0, outside: 0 });
  });
}

test('the conflict dialog keeps its two columns inside 900px in the dark', async ({ page }) => {
  const api = await open(page, { theme: 'dark', lang: 'ja', width: 900 });
  api.conflictWith = { base_url: 'https://x.example/v1' };
  await page.getByRole('button', { name: 'groq を編集' }).click();
  await page.getByLabel(/アドレス/).fill('https://y.example/v1');
  await page.getByRole('button', { name: 'プロバイダーを保存して接続を確かめる' }).click();
  const panel = page.getByRole('dialog');
  await panel.waitFor();
  const m = await panel.evaluate((el) => ({ over: el.scrollWidth - el.clientWidth }));
  expect(m.over).toBeLessThanOrEqual(0);
  const cols = await page
    .locator('.conflict__col')
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  expect(cols).toHaveLength(2);
});
