// SPDX-License-Identifier: Apache-2.0
import type { Page } from '@playwright/test';
import { answers, chatCalls } from '../support/calls';
import { composer, expect, manualConnect, send, test } from '../support/fixtures';
import { shoot } from '../support/shoot';

const rows = (page: Page) => page.locator('button.fd-index__open');
const newConversation = (page: Page) =>
  page.getByRole('button', { name: 'New conversation' }).first();

test('conversations survive a page reload in web mode only through the store contract', async ({
  web: page,
  rig,
}) => {
  // In a plain browser the store is the in-memory implementation of the store contract. A reload is the end
  // of that page's memory: the conversation is gone, and so is the typed-in connection (the token is never
  // kept anywhere, so the form comes back). Keeping conversations is the job of the Rust store behind
  // `store_*` in the app; this test does NOT show that it does (see "shell mode" below and Task 6's cargo tests).
  rig.upstream.script([{ kind: 'text', text: 'Only in memory.' }]);
  await send(page, 'remember me');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['frapto.ui']);
  expect(await page.evaluate(async () => (await indexedDB.databases()).length)).toBe(0);

  await page.reload();
  await expect(page.getByLabel('Relay address')).toBeVisible();
  await manualConnect(page, rig.relay);
  await expect(composer(page)).toBeVisible();
  await expect(page.getByText('No conversations yet.')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('article')).toHaveCount(0);
  // Nothing of it came back through the page's own storage either.
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual(['frapto.ui']);
  expect(await page.evaluate(() => document.body.innerText)).not.toContain('remember me');
});

test('delete and delete all remove conversations from the list', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  const say = async (line: string, reply: string) => {
    rig.upstream.script([{ kind: 'text', text: reply }]);
    await send(page, line);
    await expect(answers(page).last().locator('[data-state="complete"]')).toBeVisible();
  };
  await say('first topic', 'First reply.');
  const fresh = async () => {
    await newConversation(page).click();
    await expect(page.getByText('No messages yet.')).toBeVisible(); // the switch is done: text typed now stays
  };
  await fresh();
  await say('second topic', 'Second reply.');
  await fresh();
  await say('third topic', 'Third reply.');
  await expect(rows(page)).toHaveCount(3);
  expect((await shell.held()).map((h) => h.entries.length)).toEqual([2, 2, 2]);

  // Delete one (the keys of a row are on the row that is open): asked first, and nothing happens until
  // it is confirmed.
  await page.getByRole('button', { name: /^second topic/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('second topic');
  await page.getByRole('button', { name: /^Delete: second topic/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect(rows(page)).toHaveCount(3);
  expect(await shell.held()).toHaveLength(3);
  await page.getByRole('button', { name: /^Delete: second topic/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.locator('nav')).not.toContainText('second topic');
  // The store lost it: its conversation and its entries.
  await expect
    .poll(async () => (await shell.held()).map((h) => h.c.title).sort())
    .toEqual(['first topic', 'third topic']);
  expect(JSON.stringify(await shell.held())).not.toContain('Second reply.');

  // Delete all: the list is empty and so is the store.
  await page.getByRole('button', { name: 'Delete all', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Delete all conversations', exact: true })
    .click();
  await expect(page.getByText('No conversations yet.')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('article')).toHaveCount(0);
  await expect.poll(async () => (await shell.held()).length).toBe(0);
  expect(await shell.storeText()).toContain('store_remove_all');
  expect(shell.unknownCommands).toEqual([]);
});

test('after a restart a pending answer is shown as unknown outcome, never as running or complete, and stays out of the context', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  // The shell stand-in keeps its store in Node, so it outlives the page: a reload is "the app was closed and
  // opened again" as far as the page can tell. What the real store does with the file is not exercised here.
  rig.upstream.script([{ kind: 'text', text: 'Alpha answer, complete.' }]);
  await send(page, 'alpha line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();

  // A second line whose answer is still coming in when the app goes away.
  rig.upstream.script([
    { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
  ]);
  await send(page, 'stalled line');
  await expect(answers(page).nth(1)).toContainText('BBBB');
  await expect(answers(page).nth(1).locator('[data-state="streaming"]')).toBeVisible();
  // What the store holds at this moment: the answer row is `pending` (D10: written at the start and the end only).
  expect((await shell.held())[0]?.entries.map((e) => `${e.role}:${e.status}`)).toEqual([
    'user:complete',
    'answer:complete',
    'user:complete',
    'answer:pending',
  ]);

  await page.reload();
  await expect(composer(page)).toBeVisible();
  rig.upstream.releaseStalled();

  // The startup recovery ran once, before the list was drawn, and turned the pending row into unknown.
  const recover = shell.calls.filter((c) => c.cmd === 'store_recover_pending');
  expect(recover).toHaveLength(2); // one per start of the app
  expect(recover[1]?.reply).toBe(1);
  expect((await shell.held())[0]?.entries.map((e) => e.status)).toEqual([
    'complete',
    'complete',
    'complete',
    'unknown',
  ]);

  // Open the conversation: the first exchange is intact, the second says its result is unknown.
  await expect(rows(page)).toHaveCount(1);
  await rows(page).first().click();
  await expect(answers(page)).toHaveCount(2);
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await expect(answers(page).first()).toContainText('Alpha answer, complete.');
  const lost = answers(page).nth(1);
  await expect(lost.locator('[data-state="unknown"]')).toBeVisible();
  await expect(lost.locator('[data-state="unknown"]')).toContainText('Result unknown');
  await expect(
    lost.locator('[data-state="streaming"], [data-state="waiting"], [data-state="pending"]'),
  ).toHaveCount(0);
  await expect(lost.locator('[data-state="complete"]')).toHaveCount(0);
  await expect(lost).toContainText('The result is unknown');
  await expect(lost).toContainText('Not sent as context');
  // Nothing is running: the Send key is there, not the Disconnect key, and nothing was sent by the restart.
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Disconnect/ })).toHaveCount(0);
  await chatCalls(rig.upstream)[1]!.closed;
  expect(chatCalls(rig.upstream)).toHaveLength(2);

  // The next line carries the complete exchange and not the lost one.
  rig.upstream.script([{ kind: 'text', text: 'Gamma answer.' }]);
  await send(page, 'gamma line');
  await expect(answers(page).nth(2).locator('[data-state="complete"]')).toBeVisible();
  const third = JSON.stringify(chatCalls(rig.upstream)[2]?.body);
  expect(third).toContain('alpha line');
  expect(third).toContain('Alpha answer, complete.');
  expect(third).toContain('gamma line');
  expect(third).not.toContain('stalled line');
  expect(third).not.toContain('BBBB');

  await shoot(page, 'persist-restart-unknown', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
});

test('a stored pending row with no request behind it is drawn as unknown outcome, never as running', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  // The startup recovery has already run when this row turns up (another window, a row of another version),
  // so only the ledger stands between it and a cord that says "Sending" forever.
  rig.upstream.script([{ kind: 'text', text: 'A finished answer.' }]);
  await send(page, 'kept line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  const [conv] = await shell.held();
  const id = conv!.c.id;
  // Just after the last thing the store knows (no clock is read: the time of a seeded row is not what is tested).
  const at = Math.max(...conv!.entries.map((e) => e.createdAt)) + 1;
  await shell.store.append(
    {
      id: '00000000-0000-4000-8000-00000000a001',
      conversationId: id,
      role: 'user',
      text: 'a line whose request is gone',
      status: 'complete',
      createdAt: at,
    },
    at,
  );
  await shell.store.append(
    {
      id: '00000000-0000-4000-8000-00000000a002',
      conversationId: id,
      role: 'answer',
      text: '',
      status: 'pending',
      createdAt: at,
    },
    at,
  );
  // Away and back: the conversation is read from the store again.
  await page.getByRole('button', { name: 'New conversation' }).first().click();
  await expect(page.getByText('No messages yet.')).toBeVisible();
  await page.getByRole('button', { name: /^kept line/ }).click();
  await expect(answers(page)).toHaveCount(2);
  const lost = answers(page).nth(1);
  await expect(lost.locator('[data-state="unknown"]')).toBeVisible();
  await expect(
    lost.locator('[data-state="pending"], [data-state="waiting"], [data-state="streaming"]'),
  ).toHaveCount(0);
  await expect(lost).toContainText('The result is unknown');
  await expect(page.getByRole('button', { name: /^Disconnect/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  expect(chatCalls(rig.upstream)).toHaveLength(1);
});
