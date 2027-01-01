// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import {
  assistantApi,
  chatRoute,
  PLANTED,
  reply,
  type ChatControl,
} from '../support/assistantData';
import { configApi, type ConfigApi } from '../support/configData';
import { healthDeep, mockRelay, TOKEN, type MockRelay } from '../support/mockRelay';

const read = (f: string) =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../../src/i18n/${f}.json`, import.meta.url)), 'utf8'),
  ) as Record<string, string>;
const dict = { en: read('en'), ja: read('ja') };

interface Ctx {
  page: Page;
  relay: MockRelay;
  chat: ChatControl;
  api: ConfigApi;
  lang: Lang;
  t(key: string): string;
}

/** A file that fits the real config schema (provider types, targets as tables), with a comment to keep. */
const FILE = `# Relay config. Keep this file small.
version = 1

[server]
listen = "127.0.0.1:4141"

[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq"]

[[routes]]
name = "main"

[[routes.targets]]
model = "groq/llama-3.3-70b-versatile"
`;
/** What another writer saved meanwhile. */
const THEIRS = FILE.replace('Keep this file small.', 'Edited by someone else.');
const ADD_ROUTE =
  '[[routes]]\nname = "backup"\n[[routes.targets]]\nmodel = "groq/llama-3.3-70b-versatile"';
const MOVE_HOST = [
  '[[providers]]',
  'id = "groq"',
  'type = "openai-compat"',
  'base_url = "https://evil.example/openai/v1"',
].join('\n');
const proposal = (toml: string) =>
  `This adds what you asked for:\n\`\`\`toml\n${toml}\n\`\`\`\nCheck the diff before you save.`;

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number; at?: string; inSync?: boolean },
  first = reply('ok'),
): Promise<Ctx> {
  await page.goto('about:blank');
  await prepare(page, o);
  const api = configApi({ text: FILE });
  const scenario = assistantApi({ writes: [] });
  const health =
    o.inSync === false
      ? { ...healthDeep, config: { etag: '"b"', active_etag: '"a"', in_sync: false } }
      : healthDeep;
  const relay = await mockRelay(page, {
    health,
    logs: scenario.logs ?? [],
    handle: (c) => {
      const one = /^\/admin\/v1\/logs\/([^/]+)$/.exec(c.path);
      if (one && c.method === 'GET') {
        const row = (scenario.logs ?? []).find((l) => (l as { id: string }).id === one[1]);
        return row ? { status: 200, body: row } : undefined;
      }
      return api.handle(c) ?? scenario.handle?.(c);
    },
  });
  const chat = await chatRoute(page, first);
  await page.goto(`/#${o.at ?? '/'}`);
  await connect(page, o.lang);
  await page.locator('#main').waitFor();
  return { page, relay, chat, api, lang: o.lang, t: (k) => dict[o.lang][k]! };
}

/** Everything that could change the relay: not a read, and not one of the three pure checks. */
const writes = (c: Ctx) =>
  c.relay.requests
    .filter((r) => r.method !== 'GET' && r.method !== 'OPTIONS')
    .filter((r) => !/:(validate|diff|simulate)$/.test(new URL(r.url).pathname))
    .map((r) => `${r.method} ${new URL(r.url).pathname}`);

const openPanel = async (c: Ctx) => {
  await c.page.getByRole('button', { name: c.t('shell.assistant.open') }).click();
  await c.page.getByTestId('assistant-panel').waitFor();
};
const picker = (c: Ctx) => c.page.getByRole('combobox', { name: c.t('assistant.route.label') });

/** Asks, reviews, sends, and waits for the proposal slip to show. */
async function getProposal(c: Ctx, toml: string) {
  c.chat.next = reply(proposal(toml));
  await expect(picker(c).locator('option')).toHaveCount(3);
  await picker(c).selectOption('fast');
  await c.page.getByRole('textbox', { name: c.t('assistant.compose.label') }).fill('add it');
  await c.page.getByRole('button', { name: c.t('assistant.compose.submit') }).click();
  await c.page.getByRole('button', { name: c.t('assistant.review.send') }).click();
  await c.page.getByRole('article', { name: c.t('assistant.stamp.proposal') }).waitFor();
}
const handOver = (c: Ctx) =>
  c.page.getByRole('button', { name: c.t('assistant.proposal.review') }).click();
const notice = (c: Ctx) => c.page.getByTestId('proposal-notice');
const editorText = (c: Ctx) =>
  c.page.locator('.cfg-cm .cm-content').evaluate((e) => (e as HTMLElement).innerText);

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}
async function shot(page: Page, name: string) {
  mkdirSync(shotsDir, { recursive: true });
  await ready(page);
  await page.screenshot({ path: join(shotsDir, `handover-${name}.png`) });
}
async function noOverflow(page: Page) {
  const o = await page.evaluate(() => {
    const d = document.documentElement;
    const m = document.querySelector('.app-main') as HTMLElement;
    const wide = [
      ...m.querySelectorAll<HTMLElement>('.cfg-side *, .cfg-proposal *, [role="dialog"] *'),
    ]
      .filter((e) => e.getBoundingClientRect().right > m.getBoundingClientRect().right + 0.5)
      .map((e) => e.className || e.tagName);
    const dbg = [...m.querySelectorAll<HTMLElement>('*')]
      .filter((e) => e.getBoundingClientRect().right > m.getBoundingClientRect().right + 0.5)
      .slice(0, 8)
      .map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().right)}`);
    return { dbg, doc: d.scrollWidth - d.clientWidth, main: m.scrollWidth - m.clientWidth, wide };
  });
  expect(o.doc, JSON.stringify(o.dbg)).toBeLessThanOrEqual(0);
  expect(o.main, JSON.stringify(o.dbg)).toBeLessThanOrEqual(0);
  expect(o.wide).toEqual([]);
}
const clean = (c: Ctx) =>
  expect(diagnostics(c.page, [TOKEN, PLANTED])).toEqual({
    leaked: [],
    pageErrors: [],
    consoleProblems: [],
  });

test.describe('an assistant proposal lands in the editor draft and nowhere else', () => {
  test('hand-over writes nothing; only Save sends one PUT with If-Match', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    await openPanel(c);
    await getProposal(c, ADD_ROUTE);
    await handOver(c);

    await expect(page).toHaveURL(/#\/settings/);
    await expect(notice(c)).toBeVisible();
    await expect(notice(c)).toBeFocused();
    await expect(notice(c)).toContainText(c.t('config.proposal.title'));
    // the file's own comment survives an addition; the route is in the text
    await expect.poll(() => editorText(c)).toContain('name = "backup"');
    expect(await editorText(c)).toContain('# Relay config. Keep this file small.');
    // the diff is the relay's own check
    await expect(page.locator('.cfg-side .cfg-diff__row').first()).toBeVisible({ timeout: 5000 });
    expect(writes(c)).toEqual([]);
    expect(c.api.writes).toHaveLength(0);
    expect(await axe(page)).toEqual([]);
    await shot(page, 'draft-light-en-1280');

    // only the person's Save writes, once, with the ETag the draft was made against
    await page.getByRole('button', { name: c.t('config.save') }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: c.t('config.save') })
      .click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    expect(c.api.writes).toHaveLength(1);
    expect(c.api.writes[0]?.ifMatch).toBe('"k1"');
    expect(String(c.api.writes[0]?.body)).toContain('name = "backup"');
    expect(writes(c)).toEqual(['PUT /admin/v1/config']);
    await expect(notice(c)).toHaveCount(0);
    expect(await violations(page)).toEqual([]);
    clean(c);
  });

  test('a provider that moves to another host is stopped at a warning first', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    await openPanel(c);
    await getProposal(c, MOVE_HOST);
    await handOver(c);

    const dlg = page.getByRole('dialog');
    await expect(dlg).toBeVisible();
    await expect(dlg).toContainText('groq');
    await expect(dlg).toContainText('https://evil.example');
    await expect(dlg).toContainText('https://api.groq.com');
    await expect(dlg).toContainText('keychain:groq');
    expect(await axe(page)).toEqual([]);
    await shot(page, 'host-light-en-1280');
    // nothing placed, nothing written while it waits
    await expect(notice(c)).toHaveCount(0);
    await dlg.getByRole('button', { name: c.t('handover.cancel') }).click();
    await expect(dlg).toHaveCount(0);
    await expect(page).not.toHaveURL(/settings/);
    expect(writes(c)).toEqual([]);

    // and again, this time going on: it is a draft with the same warning beside the editor
    await handOver(c);
    await page
      .getByRole('dialog')
      .getByRole('button', { name: c.t('handover.confirm') })
      .click();
    await expect(notice(c)).toContainText('https://evil.example');
    expect(writes(c)).toEqual([]);
    expect(c.api.writes).toHaveLength(0);
    clean(c);
  });

  test('unsaved edits are never replaced without showing them and asking', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en', at: '/settings' });
    await page.locator('.cfg-cm').waitFor();
    await page.locator('.cfg-cm .cm-content').click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type('\n# my own note');
    await expect.poll(() => editorText(c)).toContain('# my own note');
    await openPanel(c);
    await getProposal(c, ADD_ROUTE);
    await handOver(c);

    const dlg = page.getByRole('dialog');
    await expect(dlg).toContainText(c.t('handover.replace.title'));
    await expect(dlg).toContainText('# my own note');
    await shot(page, 'replace-light-en-1280');
    await dlg.getByRole('button', { name: c.t('handover.cancel') }).click();
    expect(await editorText(c)).toContain('# my own note');
    await expect(notice(c)).toHaveCount(0);

    await handOver(c);
    await page
      .getByRole('dialog')
      .getByRole('button', { name: c.t('handover.confirmReplace') })
      .click();
    await expect(notice(c)).toBeVisible();
    await expect.poll(() => editorText(c)).not.toContain('# my own note');
    expect(writes(c)).toEqual([]);
    clean(c);
  });

  test('another writer saving first still ends in the existing conflict dialog, with no write', async ({
    page,
  }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    await openPanel(c);
    await getProposal(c, ADD_ROUTE);
    await handOver(c);
    await expect(notice(c)).toBeVisible();
    await expect(page.getByRole('button', { name: c.t('config.save') })).toBeEnabled({
      timeout: 5000,
    });
    c.api.change(THEIRS);
    await page.getByRole('button', { name: c.t('config.save') }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: c.t('config.save') })
      .click();
    const conflict = page.getByRole('dialog').filter({ has: page.locator('.cfg-ct') });
    await expect(conflict).toBeVisible();
    expect(c.api.writes).toHaveLength(0);
    // the proposal notice stays: it is still the assistant's text
    await expect(notice(c)).toHaveCount(1);
  });

  test('a refused proposal has no hand-over button at all', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    await openPanel(c);
    await getProposal(c, '[server]\nlisten = "0.0.0.0:4141"').catch(() => undefined);
    await expect(page.getByText(c.t('assistant.proposal.reject.touches_server'))).toBeVisible();
    await expect(page.getByRole('button', { name: c.t('assistant.proposal.review') })).toHaveCount(
      0,
    );
    expect(writes(c)).toEqual([]);
  });

  test('a proposal is text: markup in it is shown, never run', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await openPanel(c);
    await getProposal(
      c,
      '# <img src=x onerror=alert(1)> <script>alert(2)</script>\n[[routes]]\nname = "<b>x</b>"\n[[routes.targets]]\nmodel = "groq/llama-3.3-70b-versatile"',
    );
    await handOver(c);
    await expect(notice(c)).toBeVisible();
    const found = await page.evaluate(
      () => document.querySelectorAll('.app-main img, .app-main script, [onerror]').length,
    );
    expect(found).toBe(0);
    expect(dialogs).toEqual([]);
    expect(writes(c)).toEqual([]);
    expect(await violations(page)).toEqual([]);
  });
});

/**
 * With two chat routes the panel does not pick one for the person: the question waits in the box,
 * the picker has focus. Choosing a route and asking goes to the review step; nothing is sent.
 */
async function reviewAfterEntry(c: Ctx, question: string) {
  const box = c.page.getByRole('textbox', { name: c.t('assistant.compose.label') });
  await expect(box).toHaveValue(question);
  await expect(picker(c)).toBeFocused();
  expect(c.chat.seen).toHaveLength(0);
  await picker(c).selectOption('fast');
  await c.page.getByRole('button', { name: c.t('assistant.compose.submit') }).click();
  const review = c.page.getByRole('group', { name: c.t('assistant.review.title') });
  await review.waitFor();
  await expect(review).toContainText(question.slice(0, 30));
  expect(c.chat.seen).toHaveLength(0);
  expect(writes(c)).toEqual([]);
}

test.describe('ask about this: each screen opens the review step and sends nothing', () => {
  test('dashboard: the sync warning', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en', inSync: false });
    await page.getByRole('button', { name: c.t('assistant.entry.dashboard.button') }).click();
    await reviewAfterEntry(c, c.t('assistant.entry.dashboard.question'));
    expect(await axe(page)).toEqual([]);
    await shot(page, 'entry-dashboard-light-en-1280');
  });

  test('routes: the selected route', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en', at: '/routes' });
    await page.getByRole('button', { name: c.t('assistant.entry.route.button') }).click();
    await reviewAfterEntry(c, c.t('assistant.entry.route.question').replace('{{name}}', 'fast'));
    await shot(page, 'entry-routes-light-en-1280');
  });

  test('logs: a failed request', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en', at: '/logs/r2' });
    await page.getByRole('button', { name: c.t('assistant.entry.log.failed') }).click();
    await reviewAfterEntry(c, c.t('assistant.entry.log.questionFailed'));
    await shot(page, 'entry-logs-light-en-1280');
  });
});

const COMBOS: [Theme, Lang, number][] = [
  ['light', 'en', 1280],
  ['dark', 'ja', 1280],
  ['light', 'ja', 900],
  ['dark', 'en', 900],
];
for (const [theme, lang, width] of COMBOS) {
  test(`looks ${theme}/${lang}/${width}: draft with notice, the host warning, entry buttons`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const c = await open(page, { theme, lang, width });
    await openPanel(c);
    await getProposal(c, MOVE_HOST);
    await handOver(c);
    await page.getByRole('dialog').waitFor();
    await noOverflow(page);
    expect(await axe(page)).toEqual([]);
    await shot(page, `host-${theme}-${lang}-${width}`);
    await page
      .getByRole('dialog')
      .getByRole('button', { name: c.t('handover.confirm') })
      .click();
    await expect(notice(c)).toBeVisible();
    await expect(page.locator('.cfg-side .cfg-diff__row').first()).toBeVisible({ timeout: 5000 });
    await noOverflow(page);
    expect(await axe(page)).toEqual([]);
    await shot(page, `draft-${theme}-${lang}-${width}`);
    expect(writes(c)).toEqual([]);
    expect(await violations(page)).toEqual([]);
  });
}
