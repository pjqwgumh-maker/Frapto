// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { admin } from './admin';
import { appendToml, cmContent } from './editor';
import { installTauriShim, expect } from './fixtures';
import type { RunningRelay } from './relay';
import { shotsDir, type Lang, type Theme } from './gallery';

export type { Lang, Theme };

const read = (f: string): Record<string, string> =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../../src/i18n/${f}.json`, import.meta.url)), 'utf8'),
  );
const dict: Record<Lang, Record<string, string>> = { en: read('en'), ja: read('ja') };

/** The UI's own words for a key, so a selector follows the translation instead of a copy of it. */
export function tr(lang: Lang, key: string, vars: Record<string, string | number> = {}): string {
  const v = dict[lang][key];
  if (v === undefined) throw new Error(`no such i18n key ${key}`);
  return v.replace(/\{\{(\w+)(?:, \w+)?\}\}/g, (_, n: string) => String(vars[n] ?? `{{${n}}}`));
}

export interface Ctx {
  page: Page;
  relay: RunningRelay;
  lang: Lang;
  tr: (key: string, vars?: Record<string, string | number>) => string;
}

export interface Screen {
  name: string;
  /** `rich` seeds keys and traffic; `empty` is a relay with no providers and no routes. */
  data: 'rich' | 'empty';
  /** `app` connects through the Tauri stand-in (reload keeps the connection); `gate` is the web form. */
  mode: 'app' | 'gate';
  path: string;
  /** Anything beyond loading the path: open a dialog, make a draft, take the relay down. */
  open?: (c: Ctx) => Promise<void>;
  /** What the opener does to the relay; it is put right before the next combination. */
  damages?: 'kill' | 'config';
  /** Dialogs and gates are checked as a whole page (the dialog is the subject). */
  dialog?: boolean;
  /** A rule the audit skips for this screen, with the reason. The one place exceptions live. */
  axeSkip?: { rule: string; why: string }[];
}

const re = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const dialog = (c: Ctx, key: string, vars = {}) =>
  c.page.getByRole('dialog', { name: re(c.tr(key, vars)) });

async function readyRoutes(c: Ctx) {
  await c.page.locator('.pb-jacks').first().waitFor();
  await c.page.evaluate(() => document.fonts.ready);
}

async function moveDown(c: Ctx) {
  await c.page
    .getByRole('button', { name: c.lang === 'ja' ? /を 1 つ下へ$/ : /one down$/ })
    .first()
    .click();
}

async function openAssistant(c: Ctx) {
  await c.page.getByRole('button', { name: c.tr('shell.assistant.open') }).click();
  await c.page.getByTestId('assistant-panel').waitFor();
}

/** Route and question chosen, review drawn (nothing sent yet). */
async function assistantReview(c: Ctx) {
  await openAssistant(c);
  const picker = c.page.getByRole('combobox', { name: c.tr('assistant.route.label') });
  await picker.locator('option[value="main"]').waitFor({ state: 'attached' });
  await picker.selectOption('main');
  await c.page
    .getByRole('textbox', { name: c.tr('assistant.compose.label') })
    .fill(c.lang === 'ja' ? 'なぜ main は good に流れたの？' : 'Why did main go to good?');
  await c.page.getByRole('button', { name: c.tr('assistant.compose.submit') }).click();
  await c.page.getByRole('group', { name: c.tr('assistant.review.title') }).waitFor();
}

async function simulateMain(c: Ctx) {
  await readyRoutes(c);
  await c.page.getByRole('button', { name: c.tr('routes.simulate.button'), exact: true }).click();
}

/** A model answer that is a chat completion with this text (the page's origin is allowed, as the relay would). */
async function modelSays(c: Ctx, content: string) {
  await c.page.route(/\/v1\/chat\/completions/, (r) =>
    r.fulfill({
      status: 200,
      headers: {
        'access-control-allow-origin': 'http://127.0.0.1:4173',
        'access-control-expose-headers': 'x-frapto-request-id',
        'content-type': 'application/json',
        'x-frapto-request-id': 'req_audit_assistant',
      },
      body: JSON.stringify({
        id: 'cmpl-audit',
        object: 'chat.completion',
        model: 'main',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      }),
    }),
  );
}

const PROPOSAL_OK =
  'main tries bad/m first, and bad has one key that is resting after a rate limit, so the request moves on to good/m.\n\n' +
  'If you want a second route that skips the resting provider, this adds it:\n' +
  '```toml\n[[routes]]\nname = "steady"\n[[routes.targets]]\nmodel = "good/m"\n```\n' +
  'Check the diff before you save.';
const PROPOSAL_BAD =
  'I would change the listen address:\n```toml\n[server]\nlisten = "0.0.0.0:4141"\n```\n' +
  'and keep the key inline:\n```toml\n[[providers]]\nid = "good"\ntype = "openai-compat"\nkeys = ["sk-' +
  'AUDITliteral0123456789abcdefghij"]\n```';

async function assistantAnswered(c: Ctx, content: string) {
  await modelSays(c, content);
  await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
  await assistantReview(c);
  await c.page.getByRole('button', { name: c.tr('assistant.review.send') }).click();
  await c.page
    .getByRole('article', { name: c.tr('assistant.stamp') })
    .first()
    .waitFor();
}

const EXTRA_ROUTE = '\n[[routes]]\nname = "audit-extra"\ntargets = [{ model = "good/m" }]\n';

export const SCREENS: Screen[] = [
  {
    name: 'dashboard',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await c.page.locator('.dash-tick').first().waitFor();
    },
  },
  {
    name: 'dashboard-firstrun',
    data: 'empty',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page
        .getByRole('heading', { name: c.tr('onboarding.title'), exact: false })
        .first()
        .waitFor();
    },
  },
  {
    name: 'dashboard-invalid-config',
    data: 'rich',
    mode: 'app',
    damages: 'config',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await c.relay.editConfigFile(`version = 1\n[[providers]\nid = "oops"\n# ${Date.now()}\n`);
      // a window that is already open keeps its last read and says the edit is not in force
      await c.page.getByText(c.tr('dashboard.sync.title')).first().waitFor();
    },
  },
  {
    name: 'dashboard-invalid-fresh',
    data: 'empty',
    mode: 'app',
    damages: 'config',
    path: '/#/',
    open: async (c) => {
      // The file breaks while the window is closed; the window opens onto a relay it cannot list.
      await c.page.getByRole('heading', { name: c.tr('onboarding.title') }).waitFor();
      await c.relay.editConfigFile('version = 1\n[[providers]\nid = "oops"\n');
      await c.page.reload();
      await c.page.getByText(c.tr('readError.invalidConfig.title')).first().waitFor();
    },
  },
  {
    name: 'providers',
    data: 'rich',
    mode: 'app',
    path: '/#/providers',
    open: async (c) => {
      await c.page.getByRole('listitem', { name: /^good/ }).waitFor();
    },
  },
  {
    name: 'providers-edit',
    data: 'rich',
    mode: 'app',
    path: '/#/providers',
    open: async (c) => {
      await c.page
        .getByRole('button', { name: c.tr('providers.row.editAria', { id: 'good' }) })
        .click();
      await c.page
        .getByRole('heading', { name: c.tr('providers.form.titleEdit', { id: 'good' }) })
        .waitFor();
    },
  },
  {
    name: 'providers-add',
    data: 'rich',
    mode: 'app',
    path: '/#/providers',
    open: async (c) => {
      await c.page
        .getByRole('button', { name: c.tr('providers.add') })
        .first()
        .click();
      await c.page.getByRole('heading', { name: c.tr('providers.form.titleAdd') }).waitFor();
    },
  },
  {
    name: 'providers-delete',
    data: 'rich',
    mode: 'app',
    path: '/#/providers',
    dialog: true,
    open: async (c) => {
      await c.page
        .getByRole('button', { name: c.tr('providers.row.deleteAria', { id: 'good' }) })
        .click();
      await dialog(c, 'providers.delete.title', { id: 'good' }).waitFor();
    },
  },
  {
    name: 'keys',
    data: 'rich',
    mode: 'app',
    path: '/#/keys',
    open: async (c) => {
      await c.page.getByRole('listitem', { name: 'team-key-a' }).waitFor();
    },
  },
  {
    name: 'keys-add',
    data: 'rich',
    mode: 'app',
    path: '/#/keys',
    dialog: true,
    open: async (c) => {
      await c.page
        .getByRole('button', { name: c.tr('keys.add') })
        .first()
        .click();
      await dialog(c, 'keys.add.title').waitFor();
    },
  },
  {
    name: 'keys-delete',
    data: 'rich',
    mode: 'app',
    path: '/#/keys',
    dialog: true,
    open: async (c) => {
      await c.page
        .getByRole('button', { name: c.tr('keys.row.deleteAria', { name: 'unused-key' }) })
        .click();
      await dialog(c, 'keys.delete.title', { name: 'unused-key' }).waitFor();
    },
  },
  { name: 'routes', data: 'rich', mode: 'app', path: '/#/routes', open: readyRoutes },
  {
    name: 'routes-create',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    dialog: true,
    open: async (c) => {
      await readyRoutes(c);
      await c.page
        .getByRole('button', { name: c.tr('routes.edit.create') })
        .first()
        .click();
      await dialog(c, 'routes.create.title').waitFor();
    },
  },
  {
    name: 'routes-add-target',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    dialog: true,
    open: async (c) => {
      await readyRoutes(c);
      await c.page
        .getByRole('button', { name: c.tr('routes.edit.add') })
        .first()
        .click();
      await c.page.getByRole('dialog').waitFor();
    },
  },
  {
    name: 'routes-draft',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    open: async (c) => {
      await readyRoutes(c);
      await moveDown(c);
      await c.page.getByText(c.tr('routes.edit.status.dirty')).first().waitFor();
    },
  },
  {
    name: 'routes-simulated',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    open: async (c) => {
      await simulateMain(c);
      await c.page.locator('[data-sim-state="done"]').waitFor();
    },
  },
  {
    name: 'routes-simulate-unsaved',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    open: async (c) => {
      await readyRoutes(c);
      await moveDown(c);
      await c.page
        .getByRole('button', { name: c.tr('routes.simulate.button'), exact: true })
        .click();
      await c.page.getByRole('list', { name: c.tr('routes.simulate.list.saved') }).waitFor();
      await c.page.getByText(c.tr('routes.simulate.unsaved')).first().waitFor();
    },
  },
  {
    name: 'routes-simulate-error',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    open: async (c) => {
      await c.page.route(/:simulate/, (r) => r.abort('connectionreset'));
      await simulateMain(c);
      await c.page.getByText(c.tr('routes.simulate.error.title')).first().waitFor();
    },
  },
  {
    name: 'routes-conflict',
    data: 'rich',
    mode: 'app',
    path: '/#/routes',
    dialog: true,
    open: async (c) => {
      await readyRoutes(c);
      await moveDown(c);
      // Another window reorders the same route first.
      const cur = await admin(c.relay, 'GET', '/routes/main');
      const route = cur.json.route;
      route.targets = [...route.targets].reverse();
      const put = await admin(c.relay, 'PUT', '/routes/main', {
        body: route,
        headers: { 'if-match': cur.headers.get('etag') ?? '' },
      });
      if (put.status !== 200) throw new Error(`other window PUT: ${put.status}`);
      await c.page.getByRole('button', { name: c.tr('routes.edit.save') }).click();
      await c.page.getByRole('dialog').waitFor();
    },
  },
  {
    name: 'settings',
    data: 'rich',
    mode: 'app',
    path: '/#/settings',
    open: async (c) => {
      await c.page.locator('.cfg-cm').waitFor();
      await expect(cmContent(c.page)).toContainText('version = 1');
    },
  },
  {
    name: 'settings-diff',
    data: 'rich',
    mode: 'app',
    path: '/#/settings',
    open: async (c) => {
      await c.page.locator('.cfg-cm').waitFor();
      await expect(cmContent(c.page)).toContainText('version = 1');
      await appendToml(c.page, EXTRA_ROUTE);
      await c.page.locator('.cfg-side .cfg-diff__row').first().waitFor();
    },
  },
  {
    name: 'settings-confirm',
    data: 'rich',
    mode: 'app',
    path: '/#/settings',
    dialog: true,
    open: async (c) => {
      await c.page.locator('.cfg-cm').waitFor();
      await expect(cmContent(c.page)).toContainText('version = 1');
      await appendToml(c.page, EXTRA_ROUTE);
      await c.page.getByText(c.tr('config.status.dirty')).waitFor();
      await c.page.getByRole('button', { name: c.tr('config.save') }).click();
      await dialog(c, 'config.confirm.title').waitFor();
    },
  },
  {
    name: 'settings-json',
    data: 'rich',
    mode: 'app',
    path: '/#/settings',
    open: async (c) => {
      await c.page.locator('.cfg-cm').waitFor();
      await c.page.getByRole('button', { name: c.tr('config.mode.json'), exact: true }).click();
      await expect(cmContent(c.page)).toContainText('"version"');
    },
  },
  {
    name: 'settings-reload-guard',
    data: 'rich',
    mode: 'app',
    path: '/#/settings',
    dialog: true,
    open: async (c) => {
      // The leave guard of the desktop shell (reachable here through the Tauri stand-in):
      // unsaved settings text, then the reload key.
      await c.page.locator('.cfg-cm').waitFor();
      await expect(cmContent(c.page)).toContainText('version = 1');
      await appendToml(c.page, EXTRA_ROUTE);
      // the guard reads the draft after React has rendered it
      await c.page.getByText(c.tr('config.status.dirty')).waitFor();
      await c.page.keyboard.press('F5');
      await c.page.getByRole('dialog').waitFor();
    },
  },
  {
    name: 'logs',
    data: 'rich',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      await c.page.locator('.log-row').first().waitFor();
    },
  },
  {
    name: 'logs-detail',
    data: 'rich',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      const row = c.page.locator('.log-row[data-kind="fallback"]').first();
      await row.waitFor();
      await row.click();
      await c.page.locator('.logs .trace__step').first().waitFor();
    },
  },
  {
    name: 'logs-failed',
    data: 'rich',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      await c.page.getByLabel(c.tr('logs.filter.errors')).check();
      await c.page.locator('.log-row').first().waitFor();
    },
  },
  {
    name: 'logs-no-match',
    data: 'rich',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      await c.page.locator('.log-row').first().waitFor();
      await c.page.getByLabel(c.tr('logs.filter.search')).fill('no-such-route-anywhere');
      await c.page.getByText(c.tr('logs.nomatch.title')).first().waitFor();
    },
  },
  {
    name: 'logs-read-error',
    data: 'rich',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      await c.page.route(/\/admin\/v1\/logs/, (r) => r.abort('connectionreset'));
      await c.page.reload();
      await c.page.getByText(c.tr('logs.error.title')).first().waitFor({ timeout: 30_000 });
    },
  },
  {
    name: 'logs-empty',
    data: 'empty',
    mode: 'app',
    path: '/#/logs',
    open: async (c) => {
      await c.page.getByText(c.tr('logs.empty.title')).first().waitFor();
    },
  },
  {
    name: 'test',
    data: 'rich',
    mode: 'app',
    path: '/#/test',
    open: async (c) => {
      await c.page.getByRole('button', { name: c.tr('test.send') }).waitFor();
    },
  },
  {
    name: 'test-answered',
    data: 'rich',
    mode: 'app',
    path: '/#/test',
    open: async (c) => {
      await c.page.getByRole('button', { name: c.tr('test.send') }).click();
      await c.page.locator('.test-trace .trace').waitFor();
    },
  },
  {
    name: 'assistant-open',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await c.page.getByRole('button', { name: c.tr('shell.assistant.open') }).click();
    },
  },
  {
    name: 'assistant-noroutes',
    data: 'empty',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.getByRole('heading', { name: c.tr('onboarding.title') }).waitFor();
      await openAssistant(c);
      await c.page.getByRole('heading', { name: c.tr('assistant.empty.noRoutes.title') }).waitFor();
    },
  },
  {
    name: 'assistant-review',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await assistantReview(c);
    },
  },
  {
    name: 'assistant-waiting',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.route(/\/v1\/chat\/completions/, () => new Promise<void>(() => undefined));
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await assistantReview(c);
      await c.page.getByRole('button', { name: c.tr('assistant.review.send') }).click();
      await c.page.getByRole('button', { name: c.tr('assistant.waiting.stop') }).waitFor();
    },
  },
  {
    name: 'assistant-reply',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await assistantReview(c);
      await c.page.getByRole('button', { name: c.tr('assistant.review.send') }).click();
      await c.page
        .getByRole('article', { name: c.tr('assistant.stamp') })
        .first()
        .waitFor();
    },
  },
  {
    name: 'assistant-proposal',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await assistantAnswered(c, PROPOSAL_OK);
      await c.page.getByRole('button', { name: c.tr('assistant.proposal.review') }).waitFor();
    },
  },
  {
    name: 'assistant-proposal-refused',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await assistantAnswered(c, PROPOSAL_BAD);
      await c.page.getByText(c.tr('assistant.proposal.rejected')).first().waitFor();
    },
  },
  {
    name: 'settings-proposal-draft',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await assistantAnswered(c, PROPOSAL_OK);
      await c.page.getByRole('button', { name: c.tr('assistant.proposal.review') }).click();
      await c.page.getByText(c.tr('config.proposal.title')).first().waitFor();
    },
  },
  {
    name: 'assistant-error',
    data: 'rich',
    mode: 'app',
    path: '/#/',
    open: async (c) => {
      await c.page.route(/\/v1\/chat\/completions/, (r) =>
        r.fulfill({
          status: 503,
          contentType: 'application/json',
          body: '{"error":{"message":"PEER"}}',
        }),
      );
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await assistantReview(c);
      await c.page.getByRole('button', { name: c.tr('assistant.review.send') }).click();
      await c.page
        .getByRole('alert')
        .filter({ hasText: c.tr('assistant.error.unreachable.title') })
        .waitFor();
    },
  },
  {
    name: 'connection-lost',
    data: 'rich',
    mode: 'app',
    damages: 'kill',
    path: '/#/',
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await c.relay.kill();
      await c.page.getByText(c.tr('shell.stale.title')).first().waitFor({ timeout: 20_000 });
    },
  },
  {
    name: 'relay-missing',
    data: 'rich',
    mode: 'app',
    damages: 'kill',
    path: '/#/',
    dialog: true,
    open: async (c) => {
      await c.page.locator('.dash-keys tr[data-state]').first().waitFor();
      await c.relay.kill();
      rmSync(c.relay.discoveryPath, { force: true });
      await c.page.reload();
      await c.page.getByText(c.tr('connect.missing.title')).first().waitFor({ timeout: 20_000 });
    },
  },
  {
    name: 'gate-manual',
    data: 'rich',
    mode: 'gate',
    path: '/',
    dialog: true,
    open: async (c) => {
      await c.page.getByLabel(c.tr('connect.manual.url')).waitFor();
    },
  },
  {
    name: 'gate-token-refused',
    data: 'rich',
    mode: 'gate',
    path: '/',
    dialog: true,
    open: async (c) => {
      await c.page.getByLabel(c.tr('connect.manual.url')).fill(c.relay.baseUrl);
      await c.page
        .getByLabel(c.tr('connect.manual.token'), { exact: true })
        .fill('not-the-token-0123456789');
      await c.page.getByRole('button', { name: c.tr('connect.manual.submit') }).click();
      await c.page.getByText(c.tr('connect.auth.title')).first().waitFor();
    },
  },
];

export const COMBOS: [Theme, Lang][] = [
  ['light', 'en'],
  ['light', 'ja'],
  ['dark', 'en'],
  ['dark', 'ja'],
];
export const WIDTHS = [900, 1280, 1600];

/** Stores the visible choice, reloads, lets the app reconnect itself and runs the screen's opener. */
export async function visit(
  page: Page,
  s: Screen,
  c: { relay: RunningRelay; theme: Theme; lang: Lang; width: number },
): Promise<Ctx> {
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // a screen's own network faults are not carried to the next
  await page.goto('about:blank');
  await page.setViewportSize({ width: c.width, height: 900 });
  await page.goto(`${new URL('http://127.0.0.1:4173').origin}/`);
  await page.evaluate(
    ([lang, theme]) => localStorage.setItem('frapto.ui', JSON.stringify({ lang, theme })),
    [c.lang, c.theme],
  );
  await page.goto('about:blank');
  await page.goto(`http://127.0.0.1:4173${s.path}`);
  const ctx: Ctx = {
    page,
    relay: c.relay,
    lang: c.lang,
    tr: (k, v) => tr(c.lang, k, v),
  };
  if (s.mode === 'app')
    await page.getByRole('navigation', { name: tr(c.lang, 'shell.navLabel') }).waitFor();
  await s.open?.(ctx);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(900); // rack transition and the 600ms lamp boot settle
  return ctx;
}

export function shotPath(name: string, theme: Theme, lang: Lang, width: number): string {
  mkdirSync(shotsDir, { recursive: true });
  return join(shotsDir, `audit-${name}-${theme}-${lang}-${width}.png`);
}

export { installTauriShim };

/** Puts the relay back the way the opener found it (a new token after a restart). */
export async function heal(s: Screen, relay: RunningRelay, config: string): Promise<void> {
  if (s.damages === 'kill') await relay.restart();
  if (s.damages === 'config') await relay.editConfigFile(config);
}
