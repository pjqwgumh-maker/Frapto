// SPDX-License-Identifier: Apache-2.0
import { readFileSync, existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { admin, fakeProvider } from '../support/admin';
import { appendToml, cmContent, docText, replaceAll, saveConfigText } from '../support/editor';
import { expect, test } from '../support/fixtures';
import { baseConfig } from '../support/relay';

const LITERAL = 'sk-literal-secret-0123456789abcd';
const withLiteral = (port: number) =>
  baseConfig(
    port,
    `[[providers]]
id = "x"
type = "openai-compat"
base_url = "https://example.invalid/v1"
keys = ["${LITERAL}"]
`,
  );

async function openEditor(page: Page) {
  await page.goto('/#/settings');
  await page.locator('.cfg-cm').waitFor();
  await expect(cmContent(page)).toContainText('version = 1');
}

test.use({
  relayExtra: `# a comment that must survive a TOML save
${fakeProvider('good', ['ok'], [])}
[[routes]]
name = "main"
targets = [{ model = "good/m" }]
`,
});

test('TOML save keeps comments and key order; JSON save warns first and drops them', async ({
  connected: page,
  relay,
}) => {
  await openEditor(page);
  expect(await docText(page)).toContain('# a comment that must survive a TOML save');

  // TOML: a one-line change; the file on disk is the text as typed, comment included
  await appendToml(page, '\n[defaults]\nchat = "main"\n');
  await expect(page.locator('.cfg-side .cfg-diff__row').first()).toBeVisible();
  await saveConfigText(page);
  const onDisk = readFileSync(relay.configPath, 'utf8');
  expect(onDisk).toContain('# a comment that must survive a TOML save');
  expect(onDisk).toContain('chat = "main"');
  expect((await admin(relay, 'GET', '/config')).json.config.defaults.chat).toBe('main');

  // JSON: switching shows the warning, saving re-encodes the file and drops the comment
  await page.getByRole('button', { name: 'JSON', exact: true }).click();
  await expect(page.getByText('Saving as JSON drops comments and key order.')).toBeVisible();
  await expect(cmContent(page)).toContainText('"version"');
  await cmContent(page).click();
  await page.keyboard.press('ControlOrMeta+A');
  const json = JSON.parse(await docText(page));
  json.routes.push({ name: 'alt', targets: [{ model: 'good/m' }] });
  // paste is what CodeMirror handles itself under the strict CSP
  await replaceAll(page, JSON.stringify(json, null, 2));
  await expect(page.locator('.cfg-side .cfg-diff__row').first()).toBeVisible();
  await page.getByRole('button', { name: 'Save changes' }).click();
  const confirm = page.getByRole('dialog', { name: 'Save these changes?' });
  await expect(confirm.getByText('Saving as JSON drops comments and key order.')).toBeVisible();
  await confirm.getByRole('button', { name: 'Save changes' }).click();
  // The relay re-encodes the file when it gets JSON (and writes zero values such as
  // `max_daily_usd = 0.0`); the editor adopts that file as its new baseline, so it is clean again.
  await expect
    .poll(() => readFileSync(relay.configPath, 'utf8'), { timeout: 8000 })
    .not.toContain('# a comment');
  await expect(page.getByText(/Saved\. Relay uses the new file/)).toBeVisible();
  await expect(page.getByText('Same as the saved file.')).toBeVisible();
  const after = readFileSync(relay.configPath, 'utf8');
  expect(after).not.toContain('# a comment');
  expect(existsSync(`${relay.configPath}.bak`)).toBe(true);
  expect(readFileSync(`${relay.configPath}.bak`, 'utf8')).toContain('# a comment');
  const saved = (await admin(relay, 'GET', '/config')).json.config;
  expect(saved.defaults.chat).toBe('main');
  expect(saved.routes.map((r: { name: string }) => r.name)).toEqual(['main', 'alt']);
});

test('validate against the real relay: problems with lines, save off; a literal credential is a Problem', async ({
  connected: page,
  relay,
}) => {
  await openEditor(page);
  await appendToml(
    page,
    `\n[[providers]]\nid = "x"\ntype = "openai-compat"\nbase_url = "https://example.invalid/v1"\nkeys = ["${LITERAL}"]\n`,
  );
  await expect(page.getByText(/Problems to fix: 1/)).toBeVisible();
  const problem = page.locator('.cfg-problem').first();
  await expect(problem).toContainText('must be keychain:, env: or file: reference');
  await expect(problem).toContainText('providers[0].keys[0]'.replace('[0]', '[1]'));
  await expect(problem).toContainText(/Line \d+/);
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  // the relay's answer never repeats the literal, and the diff shows it redacted
  const diff = page.locator('.cfg-side');
  await expect(diff).not.toContainText(LITERAL);
  // nothing was written
  expect(readFileSync(relay.configPath, 'utf8')).not.toContain(LITERAL);
  // the same text sent straight to the relay is refused too, without echoing the value
  const direct = await admin(relay, 'PUT', '/config', {
    raw:
      readFileSync(relay.configPath, 'utf8') +
      `\n[[providers]]\nid = "x"\ntype = "openai-compat"\nbase_url = "https://example.invalid/v1"\nkeys = ["${LITERAL}"]\n`,
    headers: {
      'content-type': 'application/toml',
      'if-match': (await admin(relay, 'GET', '/config')).json.etag,
    },
  });
  expect(direct.status).toBe(422);
  expect(direct.text).not.toContain(LITERAL);
});

test('a hand edit with a literal credential: the file banner, the Problem, and the running config keeps working', async ({
  connected: page,
  relay,
}) => {
  await relay.editConfigFile(withLiteral(relay.port));
  await openEditor(page);
  await expect(page.getByText('The saved file has problems')).toBeVisible();
  await expect(page.getByText('Credential-looking text is in this file')).toBeVisible();
  await expect(page.locator('.cfg-problem').first()).toBeVisible();
  // the relay kept the last good settings (it has no route main now: the file lost it): health still answers
  expect((await fetch(`${relay.baseUrl}/admin/v1/health`)).status).toBe(200);
  expect((await admin(relay, 'GET', '/config')).json.valid).toBe(false);
});

test('hand edit makes the file invalid: warning shown, the running config keeps serving chats', async ({
  connected: page,
  relay,
}) => {
  await openEditor(page);
  await appendToml(page, '\n[defaults]\nchat = "main"\n');
  await saveConfigText(page);
  await relay.editConfigFile('this is { not toml\n');
  // the editor shows a warning once the file change arrives
  await expect(page.getByText('The saved file has problems')).toBeVisible({ timeout: 10_000 });
  // The relay keeps serving chats from the last good config...
  const chat = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'main', messages: [{ role: 'user', content: 'hi' }] }),
  });
  expect(chat.status).toBe(200);
  await chat.text();
  // ...but the resource endpoints answer 422 invalid_config while the file on disk is broken
  // (a mock relay never did); the config endpoint still answers 200 with valid=false.
  expect((await admin(relay, 'GET', '/routes')).status).toBe(422);
  const cfg = await admin(relay, 'GET', '/config');
  expect(cfg.status).toBe(200);
  expect(cfg.json.valid).toBe(false);
  // the list screens name the file as the cause and point at the config editor
  for (const [hash, again] of [
    ['routes', 'routes'],
    ['providers', 'providers'],
    ['keys', 'keys'],
  ] as const) {
    await page.goto(`/#/${hash}`);
    await expect(
      page.getByRole('heading', { name: "Relay's config file has a problem" }),
      again,
    ).toBeVisible();
    await expect(page.getByText(/last good settings/)).toBeVisible();
  }
  await page.getByRole('link', { name: 'Open the config editor' }).click();
  await expect(page.getByText('The saved file has problems')).toBeVisible();
  // fixing the file brings the lists back
  await relay.editConfigFile(baseConfig(relay.port, ''));
  await page.goto('/#/keys');
  await expect(
    page.getByRole('heading', { name: "Relay's config file has a problem" }),
  ).toHaveCount(0, { timeout: 10_000 });
});

test('412: the file was hand-edited after it was loaded', async ({ connected: page, relay }) => {
  await openEditor(page);
  await appendToml(page, '\n# my edit\n');
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  // somebody edits the file behind our back
  const theirs = readFileSync(relay.configPath, 'utf8') + '\n[defaults]\nchat = "main"\n';
  await relay.editConfigFile(theirs);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page
    .getByRole('dialog', { name: 'Save these changes?' })
    .getByRole('button', { name: 'Save changes' })
    .click();
  const conflict = page.getByRole('dialog').filter({ has: page.locator('.cfg-ct') });
  await expect(conflict).toBeVisible();
  expect(readFileSync(relay.configPath, 'utf8')).toBe(theirs); // nothing overwritten
  await expect(conflict.locator('.cfg-ct[data-side="theirs"]')).toBeVisible();
  await expect(conflict.locator('.cfg-ct[data-side="mine"]')).toBeVisible();
  await conflict.getByRole('button', { name: 'Keep my text and check it again' }).click();
  // my text is now on top of theirs, and still unsaved until I save
  expect(await docText(page)).toContain('# my edit');
  expect(await docText(page)).toContain('chat = "main"');
  await saveConfigText(page);
  const final = readFileSync(relay.configPath, 'utf8');
  expect(final).toContain('# my edit');
  expect(final).toContain('chat = "main"');
});
