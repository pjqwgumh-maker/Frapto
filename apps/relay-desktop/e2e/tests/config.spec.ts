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
import { BASE, configApi, EDITED, THEIRS, type ConfigApi } from '../support/configData';
import { healthDeep, mockRelay, TOKEN } from '../support/mockRelay';

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; height?: number },
  api: ConfigApi = configApi(),
) {
  await page.goto('about:blank');
  await prepare(page, o);
  const relay = await mockRelay(page, { health: healthDeep, logs: [], handle: api.handle });
  await page.goto('/#/settings');
  await connect(page, o.lang);
  await page.locator('.cfg-cm').waitFor();
  return { relay, api };
}

/** Whole screen: grow the viewport to the content (the shell is sticky). */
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

async function view(page: Page, name: string): Promise<string> {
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

const content = (page: Page) => page.locator('.cfg-cm .cm-content');

/** The editor's whole text, as CodeMirror holds it. */
const docText = (page: Page) => content(page).evaluate((e) => (e as HTMLElement).innerText);

/**
 * Puts text in the way a paste does: CodeMirror handles the event itself. (CDP's insertText
 * goes through the browser's editing code, which writes style attributes the CSP refuses.)
 */
async function paste(page: Page, text: string) {
  await content(page).evaluate((el, t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    );
  }, text);
}

async function replaceAll(page: Page, text: string) {
  await content(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  await paste(page, text);
}

/** The sort of thing a user types last: a line that is not TOML at all. */
async function appendLine(page: Page, line: string) {
  await content(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await paste(page, line);
}

async function overflow(page: Page) {
  return page.evaluate(() => {
    const d = document.documentElement;
    const m = document.querySelector('.app-main') as HTMLElement;
    return { doc: d.scrollWidth - d.clientWidth, main: m.scrollWidth - m.clientWidth };
  });
}

test('shots: the text, with TOML colours readable in light and dark', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    await expect(content(page)).toContainText('version = 1');
    expect(await docText(page)).toContain('keychain:groq');
    console.log(await shotAll(page, `config-rest-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const o = await overflow(page);
    expect(o.doc).toBeLessThanOrEqual(0);
    expect(o.main).toBeLessThanOrEqual(0);
    expect(await violations(page)).toEqual([]);
  }
});

test('shots: a line error, then a valid text with three changes', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    await appendLine(page, '\nthis is not toml');
    await expect(page.locator('.cfg-problem').first()).toBeVisible();
    await expect(
      page.getByRole('button', { name: lang === 'en' ? 'Save changes' : '変更を保存' }),
    ).toBeDisabled();
    console.log(await shotAll(page, `config-invalid-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);

    await replaceAll(page, EDITED);
    await expect(page.locator('.cfg-side .cfg-diff__row')).toHaveCount(4, { timeout: 5000 });
    await expect(page.locator('.cfg-diff__row').first()).toBeVisible();
    const save = page.getByRole('button', { name: lang === 'en' ? 'Save changes' : '変更を保存' });
    await expect(save).toBeEnabled();
    console.log(await shotAll(page, `config-diff-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    const o = await overflow(page);
    expect(o.doc).toBeLessThanOrEqual(0);
    expect(o.main).toBeLessThanOrEqual(0);
    expect(await violations(page)).toEqual([]);
  }
});

test('a problem link moves the cursor to its line', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await replaceAll(page, `${BASE}\n[[routes]]\nname = "empty"\ntargets = []\n`);
  const link = page.getByRole('button', { name: /Go to line \d+ in the editor/ });
  await expect(link).toBeVisible({ timeout: 5000 });
  await link.click();
  // The cursor is at the start of that line: what is typed next lands in front of it.
  await page.keyboard.type('#');
  expect(await docText(page)).toContain('#[[routes]]\nname = "empty"');
});

test('shots: JSON mode says that comments are lost', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    await open(page, { theme, lang, width });
    await page.getByRole('button', { name: 'JSON', exact: true }).click();
    await expect(content(page)).toContainText('"version"');
    await expect(page.locator('.fr-banner').first()).toBeVisible();
    console.log(await shotAll(page, `config-json-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
  }
});

test('Save asks first, then writes the TOML as typed with If-Match', async ({ page }) => {
  const { api } = await open(page, { theme: 'light', lang: 'en' });
  await replaceAll(page, EDITED);
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeEnabled({ timeout: 5000 });
  await save.click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.locator('.cfg-diff__row').first()).toBeVisible();
  console.log(await view(page, 'config-confirm-light-en-1280'));
  expect(await axe(page)).toEqual([]);
  expect(api.writes).toHaveLength(0);
  await dlg.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/Saved\./)).toBeVisible();
  expect(api.writes).toHaveLength(1);
  expect(api.writes[0]?.ifMatch).toBe('"k1"');
  expect(api.writes[0]?.body).toBe(EDITED);
});

test('shots: a 412 shows both versions as lines and overwrites nothing', async ({ page }) => {
  for (const [theme, lang, width] of [
    ['light', 'en', 1280],
    ['dark', 'ja', 1280],
    ['light', 'ja', 900],
  ] as const) {
    const { api } = await open(page, { theme, lang, width });
    await replaceAll(page, EDITED);
    const save = page.getByRole('button', { name: lang === 'en' ? 'Save changes' : '変更を保存' });
    await expect(save).toBeEnabled({ timeout: 5000 });
    api.change(THEIRS); // another writer, behind our back
    await save.click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: lang === 'en' ? 'Save changes' : '変更を保存' })
      .click();
    const conflict = page.getByRole('dialog').filter({ has: page.locator('.cfg-ct') });
    await expect(conflict).toBeVisible();
    await expect(conflict.locator('.cfg-ct[data-side="theirs"]')).toBeVisible();
    await expect(conflict.locator('.cfg-ct[data-side="mine"]')).toBeVisible();
    expect(api.writes).toHaveLength(0);
    console.log(await view(page, `config-conflict-${theme}-${lang}-${width}`));
    expect(await axe(page)).toEqual([]);
    // The dialog fits the viewport.
    const o = await overflow(page);
    expect(o.doc).toBeLessThanOrEqual(0);
  }
});

test('conflict: keep mine rebases onto the server file and writes nothing by itself', async ({
  page,
}) => {
  const { api } = await open(page, { theme: 'light', lang: 'en' });
  await replaceAll(page, EDITED);
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeEnabled({ timeout: 5000 });
  api.change(THEIRS);
  await save.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('button', { name: 'Keep my text and check it again' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(api.writes).toHaveLength(0);
  // The other writer's setting is in the text now, and so are mine.
  const t = await docText(page);
  expect(t).toContain('gemma2-9b-it');
  expect(t).toContain('4142');
});

test('the file on disk has problems: a warning on top, and the text stays editable', async ({
  page,
}) => {
  await open(page, { theme: 'light', lang: 'en' }, configApi({ invalidOnDisk: true }));
  await expect(page.getByText('The saved file has problems')).toBeVisible();
  await replaceAll(page, `${BASE}# fixed\n`);
  await expect(page.getByRole('button', { name: 'Discard changes' })).toBeEnabled();
});

test('credential literals in the file: a warning, no key in the console', async ({ page }) => {
  // The relay sends X-Frapto-Warning, but a browser may not read it across origins (the relay does
  // not list it in Access-Control-Expose-Headers), so the screen has to see the literal in the text.
  const literal = BASE.replace('keychain:groq', 'sk-not-a-real-key-0123456789');
  await open(page, { theme: 'light', lang: 'en' }, configApi({ text: literal, literals: true }));
  await expect(page.getByText('Credential-looking text is in this file')).toBeVisible();
  console.log(await view(page, 'config-literals-light-en-1280'));
  const d = diagnostics(page, [TOKEN]);
  expect(d.leaked).toEqual([]);
});

test('Tab leaves the editor, and the editor styles need no unsafe CSP', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await content(page).click();
  await page.keyboard.press('Tab');
  // Focus is no longer inside the editor's shadow root.
  const inside = await page.evaluate(() => {
    const host = document.querySelector('.cfg-cm') as HTMLElement;
    const a = document.activeElement;
    return a === host || host.contains(a) || !!host.shadowRoot?.activeElement;
  });
  expect(inside).toBe(false);
  expect((await docText(page)).replace(/\n+/g, '\n').trim()).toBe(
    BASE.replace(/\n+/g, '\n').trim(),
  );
  expect(await violations(page)).toEqual([]);
  const rec = diagnostics(page, [TOKEN]);
  expect(rec.consoleProblems).toEqual([]);
});

test('a 1 MiB file stays responsive: a key press shows up quickly', async ({ page }) => {
  const filler = Array.from({ length: 14000 }, (_v, i) => `# line ${i} ${'x'.repeat(60)}\n`).join(
    '',
  );
  await open(page, { theme: 'light', lang: 'en' }, configApi({ text: `${BASE}${filler}` }));
  await expect(content(page)).toContainText('version = 1');
  await content(page).click();
  await page.keyboard.press('ControlOrMeta+Home');
  const times: number[] = [];
  for (const ch of 'abcdefghijklmnopqrst') {
    const t0 = Date.now();
    await page.keyboard.press(ch);
    // The key is in the text and the next frame has been painted.
    await page.evaluate(
      (c) =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => {
            const host = document.querySelector('.cfg-cm') as HTMLElement;
            const first = host.shadowRoot?.querySelector('.cm-line')?.textContent ?? '';
            if (!first.includes(c)) throw new Error('key not shown');
            done();
          }),
        ),
      ch,
    );
    times.push(Date.now() - t0);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)]!;
  const worst = times[times.length - 1]!;
  console.log(`1 MiB input latency: median ${median} ms, worst ${worst} ms`);
  expect(median).toBeLessThan(120);
  expect(worst).toBeLessThan(400);
});

test('typing, Enter, Backspace and undo work under the strict CSP', async ({ page }) => {
  await open(page, { theme: 'light', lang: 'en' });
  await content(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('# abc');
  await page.keyboard.press('Enter');
  await page.keyboard.type('# def');
  await page.keyboard.press('Backspace');
  expect(await docText(page)).toContain('# abc\n# de');
  await page.keyboard.press('ControlOrMeta+Z');
  await page.keyboard.press('ControlOrMeta+Z');
  expect(await docText(page)).not.toContain('# de');
  expect(await violations(page)).toEqual([]);
  expect(diagnostics(page, [TOKEN]).consoleProblems).toEqual([]);
});
