// SPDX-License-Identifier: Apache-2.0
import { answers, chatCalls, pagePosts } from '../support/calls';
import { composer, expect, send, test } from '../support/fixtures';
import { scanForSecrets } from '../support/secrets';
import { shoot } from '../support/shoot';

test('shows the missing-relay gate when the relay is killed and recovers after restart without resending', async ({
  shellPage: page,
  rig,
  shell,
  watch,
}) => {
  const tokens = [rig.relay.token];
  const nowhere = async (where: string) =>
    expect(await scanForSecrets(page, tokens), where).toEqual([]);
  const reads = () => shell.calls.filter((c) => c.cmd === 'relay_connection').length;

  rig.upstream.script([{ kind: 'text', text: 'Before the relay died.' }]);
  await send(page, 'first line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('first line');

  // The relay goes away. The page is told by its event stream: what was on screen stays, sending is paused.
  await rig.relay.kill();
  await expect(page.getByText('Relay is not answering.')).toBeVisible();
  await expect(page.getByText('Sending is paused. You can keep writing.')).toBeVisible();
  await expect(answers(page).first()).toContainText('Before the relay died.');
  await composer(page).fill('a line written while it was down');
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await nowhere('lost banner');

  // Reconnect asks the shell for the details again; the relay is not there, twice, so the gate takes over.
  const before = reads();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByText('Relay is not answering.')).toBeVisible();
  const second = reads();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect.poll(reads).toBeGreaterThan(second);
  await expect(page.getByRole('heading', { name: 'Not connected to Relay' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Look again' })).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await nowhere('missing gate');
  await shoot(page, 'relaylife-missing', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
  await shoot(page, 'relaylife-missing', { themes: ['light'], langs: ['en'] }); // back to the English, light screen

  // The relay comes back (same address, a new token). Look again reads the new details.
  await rig.relay.restart();
  const old = tokens[0]!;
  tokens.push(rig.relay.token);
  watch.secret(rig.relay.token);
  expect(rig.relay.token).not.toBe(old);
  await page.getByRole('button', { name: 'Look again' }).click();
  await expect(composer(page)).toBeVisible();

  // The same conversation, with what was in it and what was being written, and nothing sent in the meantime.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('first line');
  await expect(answers(page).first()).toContainText('Before the relay died.');
  await expect(composer(page)).toHaveValue('a line written while it was down');
  await expect(answers(page)).toHaveCount(1);
  expect(chatCalls(rig.upstream)).toHaveLength(1);
  expect(pagePosts(watch)).toHaveLength(1);
  await nowhere('after recovery');

  // Sending again is the person's act: one new request, with the new token, and it goes through.
  rig.upstream.script([{ kind: 'text', text: 'After the restart.' }]);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
  await expect(answers(page).nth(1)).toContainText('After the restart.');
  expect(chatCalls(rig.upstream)).toHaveLength(2);
  expect(pagePosts(watch)).toHaveLength(2);
  const last = JSON.stringify(chatCalls(rig.upstream)[1]?.body);
  expect(last).toContain('a line written while it was down');
  expect(last).toContain('first line'); // a complete exchange is context
  expect(rig.relay.stdout() + rig.relay.stderr()).not.toContain(rig.relay.token);
  expect(shell.unknownCommands).toEqual([]);
});

test('a rotated token mid-session fails the next line as auth, is not sent again, and reconnecting reads the new one', async ({
  shellPage: page,
  rig,
  shell,
  watch,
}) => {
  const old = rig.relay.token;
  rig.upstream.script([{ kind: 'text', text: 'Under the old token.' }]);
  await send(page, 'first line');
  await expect(answers(page).first().locator('[data-state="complete"]')).toBeVisible();

  await rig.relay.rotateToken();
  const fresh = rig.relay.token;
  expect(fresh).not.toBe(old);
  watch.secret(fresh);

  // The page still holds the old token: the relay answers 401 before doing anything.
  await send(page, 'second line');
  const refused = answers(page).nth(1);
  await expect(refused.locator('[data-state="failed"]')).toBeVisible();
  await expect(refused.locator('[data-state="failed"]')).toContainText('Failed');
  await expect(refused).toContainText(
    'Relay did not accept the connection. Reconnect to Relay, then try again.',
  );
  await expect(page.getByText('Relay did not accept the last message.')).toBeVisible();
  await expect(refused.locator('[data-state="unknown"], [data-state="complete"]')).toHaveCount(0);
  expect(await scanForSecrets(page, [old, fresh])).toEqual([]);
  // No second try with a fresh token behind the person's back, and the provider never heard of it.
  expect(pagePosts(watch)).toHaveLength(2);
  expect(chatCalls(rig.upstream)).toHaveLength(1);

  // Reconnect reads the new token from the shell. The refused line is not sent by that.
  const reads = () => shell.calls.filter((c) => c.cmd === 'relay_connection').length;
  const before = reads();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByText('Relay did not accept the last message.')).toHaveCount(0);
  expect(pagePosts(watch)).toHaveLength(2);

  rig.upstream.script([{ kind: 'text', text: 'Under the new token.' }]);
  await send(page, 'second line, again');
  await expect(answers(page).nth(2).locator('[data-state="complete"]')).toBeVisible();
  expect(pagePosts(watch)).toHaveLength(3);
  expect(chatCalls(rig.upstream)).toHaveLength(2);
  // The refused exchange is not context; the complete one is.
  const body = JSON.stringify(chatCalls(rig.upstream)[1]?.body);
  expect(body).toContain('first line');
  expect(body).toContain('second line, again');
  expect(body).not.toMatch(/second line(?!, again)/);
  expect(await scanForSecrets(page, [old, fresh])).toEqual([]);
});

test('a rotated token leads to auth_failed with no token text on screen', async ({
  page,
  rig,
  shell,
  watch,
}) => {
  const old = rig.relay.token;
  await page.setViewportSize({ width: 1280, height: 860 });
  await rig.relay.rotateToken();
  const fresh = rig.relay.token;
  watch.secret(fresh);
  // What the shell hands over is the old token (a stale value, as a left-over environment variable would be):
  // the relay answers, so it is found, and then it refuses the token.
  shell.tokenOverride = old;
  await page.goto('/');
  const gate = page.getByRole('heading', { name: 'Relay did not accept the connection' });
  await expect(gate).toBeVisible();
  await expect(page.getByText('Relay is running, but it refused the token.')).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  expect(await scanForSecrets(page, [old, fresh])).toEqual([]);
  const text = await page.locator('body').innerText();
  expect(text).not.toContain(old);
  expect(text).not.toContain(fresh);
  expect(text).not.toMatch(/frl_/);
  await shoot(page, 'relaylife-auth', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
  await shoot(page, 'relaylife-auth', { themes: ['light'], langs: ['en'] }); // back to the English, light screen

  // The shell now reads the right one; Look again connects.
  shell.tokenOverride = undefined;
  await page.getByRole('button', { name: 'Look again' }).click();
  await expect(composer(page)).toBeVisible();
  expect(await scanForSecrets(page, [old, fresh])).toEqual([]);
  expect(shell.unknownCommands).toEqual([]);
});
