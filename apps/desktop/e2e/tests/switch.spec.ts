// SPDX-License-Identifier: Apache-2.0
import { answers, chatCalls } from '../support/calls';
import { composer, expect, send, test } from '../support/fixtures';
import { scanForSecrets } from '../support/secrets';

const newConversation = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'New conversation' }).first();

test('switching conversation mid-stream: the answer stays in its own conversation, closed as stopped, and the other one can send at once', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  const tokens = [rig.relay.token];
  // The first answer is held open after three pieces.
  rig.upstream.script([
    { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
    { kind: 'text', text: 'Reply for the second conversation.' },
  ]);
  await send(page, 'line in one');
  await expect(answers(page).first()).toContainText('BBBB');
  await expect(answers(page).first().locator('[data-state="streaming"]')).toBeVisible();

  // Away, into a new conversation, while the first is still being answered.
  await newConversation(page).click();
  await expect(page.getByText('No messages yet.')).toBeVisible();
  await expect(answers(page)).toHaveCount(0); // none of the first conversation's answer is drawn here
  await expect(page.getByText('BBBB')).toHaveCount(0);

  // The other conversation is not held up by the first: its line goes out now.
  await send(page, 'line in two');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await expect(answers(page).first()).toContainText('Reply for the second conversation.');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('line in two');
  expect(chatCalls(rig.upstream)).toHaveLength(2);

  // Leaving ends the wait on the first answer (the same as Disconnect): it is closed as stopped, with the text
  // it had, in ITS conversation. The provider letting go afterwards changes nothing anywhere.
  await expect
    .poll(async () => {
      const h = (await shell.held()).find((x) => x.c.title === 'line in one');
      return h?.entries.map((e) => e.status).join();
    })
    .toBe('complete,stopped');
  rig.upstream.releaseStalled();
  await expect(rig.upstream.requests[0]!.closed).resolves.toBeUndefined();
  await expect(page.getByText('DDDD')).toHaveCount(0);
  await expect(answers(page)).toHaveCount(1);
  expect(await scanForSecrets(page, tokens)).toEqual([]);

  // Back in the first conversation the answer is there, stopped, and only there.
  await page.getByRole('button', { name: /^line in one/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('line in one');
  await expect(answers(page)).toHaveCount(1);
  await expect(answers(page).first().locator('[data-state="stopped"]')).toBeVisible();
  await expect(answers(page).first()).toContainText('AAAA BBBB');
  await expect(answers(page).first()).not.toContainText('DDDD');
  await expect(answers(page).first()).not.toContainText('Reply for the second conversation.');
  const held = await shell.held();
  const one = held.find((h) => h.c.title === 'line in one')!;
  const two = held.find((h) => h.c.title === 'line in two')!;
  const textOf = (h: typeof one) => h.entries.map((e) => e.text).join('|');
  expect(textOf(one)).toContain('AAAA BBBB');
  expect(textOf(one)).not.toContain('DDDD');
  expect(textOf(one)).not.toContain('Reply for the second');
  expect(textOf(two)).not.toContain('AAAA');
  expect(two.entries.map((e) => e.status)).toEqual(['complete', 'complete']);
});

test('each conversation keeps its own unsent text', async ({ shellPage: page, rig }) => {
  rig.upstream.script([
    { kind: 'text', text: 'One.' },
    { kind: 'text', text: 'Two.' },
  ]);
  await send(page, 'first topic');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await composer(page).fill('half written about the first');

  await newConversation(page).click();
  await expect(page.getByText('No messages yet.')).toBeVisible();
  await expect(composer(page)).toHaveValue(''); // the first one's text is not carried over
  await send(page, 'second topic');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await composer(page).fill('half written about the second');

  await page.getByRole('button', { name: /^first topic/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('first topic');
  await expect(composer(page)).toHaveValue('half written about the first');
  await page.getByRole('button', { name: /^second topic/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('second topic');
  await expect(composer(page)).toHaveValue('half written about the second');
});

test('a line the store could not take is given back to the composer, and nothing is sent', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  rig.upstream.script([{ kind: 'text', text: 'Now it works.' }]);
  await send(page, 'opening line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  const before = chatCalls(rig.upstream).length;

  shell.failNext.set('store_append', 'io');
  await composer(page).fill('the line that fails');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.getByText('The conversation store could not be read or written.'),
  ).toBeVisible();
  await expect(composer(page)).toHaveValue('the line that fails'); // not lost
  expect(chatCalls(rig.upstream)).toHaveLength(before); // and never sent

  // Sending it again is the person's choice, and works.
  rig.upstream.script([{ kind: 'text', text: 'Second try.' }]);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
  await expect(composer(page)).toHaveValue('');
  expect(chatCalls(rig.upstream)).toHaveLength(before + 1);
});

test('leaving while the line is still being stored sends nothing and shows nothing of it in the new place', async ({
  shellPage: page,
  rig,
  shell,
}) => {
  // The store is slow to take the line; the person goes to a new conversation in the meantime.
  let let_go!: () => void;
  shell.holdNext.set('store_append', new Promise<void>((r) => (let_go = r)));
  rig.upstream.script([{ kind: 'text', text: 'Should never be asked for.' }]);
  await composer(page).fill('line that is slow to store');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => shell.calls.some((c) => c.cmd === 'store_append')).toBe(true);

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('line that is slow to store');
  await newConversation(page).click();
  // The switch is done when the title of the conversation we left is gone (the empty ledger says nothing:
  // the held line is not drawn yet).
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New conversation');
  let_go();
  // The held write ends; the abandoned send settles.
  await expect
    .poll(async () => {
      const h = (await shell.held()).find((x) => x.c.title === 'line that is slow to store');
      return h?.entries.map((e) => `${e.role}:${e.status}`).join();
    })
    .toBe('user:complete,answer:stopped');

  // Nothing went to the relay, and nothing of the abandoned line is drawn where the person is now.
  expect(chatCalls(rig.upstream)).toHaveLength(0);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New conversation');
  await expect(page.getByText('No messages yet.')).toBeVisible();
  await expect(answers(page)).toHaveCount(0);
  await expect(page.getByText('line that is slow to store').first()).toBeVisible(); // in the list, as its title
  await expect(page.locator('article')).toHaveCount(0);
  // And the new conversation can send at once.
  await send(page, 'fresh line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  expect(chatCalls(rig.upstream)).toHaveLength(1);
});
