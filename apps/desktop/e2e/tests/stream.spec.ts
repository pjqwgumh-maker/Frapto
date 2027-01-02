// SPDX-License-Identifier: Apache-2.0
import { answers, chatCalls } from '../support/calls';
import { expect, send, test } from '../support/fixtures';
import { shoot } from '../support/shoot';

test('streams text into the ledger and ends with a complete cord and a route stamp', async ({
  web: page,
  rig,
}) => {
  // The provider holds the stream open after two pieces: what has arrived is on the page while the cord
  // still says "Answering", and the rest follows when the provider lets go.
  rig.upstream.script([
    { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
  ]);
  await send(page, 'spell it out');

  const answer = answers(page).first();
  await expect(answer).toContainText('AAAA');
  await expect(answer).toContainText('BBBB');
  await expect(answer).not.toContainText('DDDD');
  await expect(answer.locator('[data-state="streaming"]')).toBeVisible();
  await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Disconnect/ })).toBeVisible();

  rig.upstream.releaseStalled();
  await expect(answer).toContainText('AAAA BBBB CCCC DDDD');
  const cord = answer.locator('[data-state="complete"]');
  await expect(cord).toBeVisible();
  await expect(cord).toContainText('Complete');
  await expect(answer.locator('[data-state="streaming"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

  // The stamp: which route served it, which target, how many tries, and no fallback to report.
  const stamp = answer.locator('.fd-stamp');
  await expect(stamp).toContainText('main');
  await expect(stamp).toContainText('up/m');
  await expect(stamp).toContainText('1 attempt');
  await expect(stamp).not.toContainText('fell back');
  await expect(answer).not.toContainText('Not sent as context');

  expect(chatCalls(rig.upstream)).toHaveLength(1);
  await shoot(page, 'stream-complete', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
});

test.describe('with a second provider behind the route', () => {
  test.use({ rigOptions: { fallback: true } });

  test('shows the fallback target and the fixed fallback wording in the stamp', async ({
    web: page,
    rig,
  }) => {
    // The first target answers 429 (the relay tries it as often as it sees fit), the second one answers.
    rig.upstream.script([
      {
        kind: 'http_error',
        status: 429,
        body: { error: { message: 'PEER-TEXT-MUST-NOT-APPEAR: quota is gone for org-123' } },
      },
    ]);
    rig.backup!.script([{ kind: 'text', text: 'Answered by the second target.' }]);
    await send(page, 'please answer');

    const answer = answers(page).first();
    await expect(answer).toContainText('Answered by the second target.');
    await expect(answer.locator('[data-state="complete"]')).toBeVisible();

    const stamp = answer.locator('.fd-stamp');
    // route -> target, the attempts (the failed one counts) and the fixed wording for the reason.
    await expect(stamp).toContainText('main');
    await expect(stamp).toContainText('bk/m');
    await expect(stamp).not.toContainText('up/m');
    await expect(stamp).toContainText('2 attempts');
    await expect(stamp).toContainText('fell back: rate limited');
    // Only the closed wording reaches the screen, never what the relay or the provider wrote.
    const page_text = await page.locator('body').innerText();
    expect(page_text).not.toContain('PEER-TEXT-MUST-NOT-APPEAR');
    expect(page_text).not.toMatch(/up:rate_limited|rate_limited:|org-123/);

    // The failed target was tried, the second answered once, and the page sent one request, not two.
    expect(chatCalls(rig.upstream).length).toBeGreaterThanOrEqual(1);
    expect(chatCalls(rig.backup!)).toHaveLength(1);
    await shoot(page, 'stream-fallback', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
  });
});

test('model text containing ANSI, bidi and html is shown as plain safe text', async ({
  shellPage: page,
  rig,
  shell,
  watch,
}) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  const hostile = [
    'Start \u001b[31mRED\u001b[0m and \u001b]0;window-title\u0007OSC done.',
    'Bidi: \u202Eevil\u202C \u2066iso\u2069 end.',
    'Html: <img src="http://evil.example/pixel.png" onerror="alert(1)"><script>alert(2)</script> <b>bold</b>',
    'Link: [click me](http://evil.example/phish) and <a href="http://evil.example/a">anchor</a>',
    'Final line.',
  ].join('\n\n');
  rig.upstream.script([{ kind: 'text', text: hostile, chunks: 9 }]);
  await send(page, 'say something hostile');

  const answer = answers(page).first();
  await expect(answer.locator('[data-state="complete"]')).toBeVisible();
  await expect(answer).toContainText('Final line.');

  // Readable as text: the HTML and the link syntax are characters on the page.
  await expect(answer).toContainText('<script>alert(2)</script>');
  await expect(answer).toContainText('<b>bold</b>');
  await expect(answer).toContainText('[click me](http://evil.example/phish)');
  await expect(answer).toContainText('RED');

  // No control characters, no ANSI, no bidi controls, survive in what is drawn.
  const text = (await answer.locator('.fd-entry__body').textContent()) ?? '';
  expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/);
  expect(text).not.toContain('[31m');
  expect(text).not.toContain('window-title\u0007');

  // What was saved is clean too (the driver cleans before the text is kept; the ledger cleans once more on
  // the way to the screen, so each layer is checked on its own: this one through the store).
  const saved = (await shell.held())[0]?.entries.find((e) => e.role === 'answer')?.text ?? '';
  expect(saved).toContain('Final line.');
  expect(saved).toContain('<script>alert(2)</script>');
  expect(saved).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  expect(saved).not.toContain('[31m');

  // Nothing active was made out of it: no element of the model's own, no link, no image, no script.
  const body = answer.locator('.fd-entry__body');
  await expect(body.locator('a, img, script, iframe, svg, b, button, input, style')).toHaveCount(0);
  await expect(body.locator('[href], [src], [onerror], [style]')).toHaveCount(0);
  expect(dialogs).toEqual([]);

  // And the page asked for nothing from the address the model wrote.
  expect(watch.requests.filter((r) => r.url.includes('evil.example'))).toEqual([]);
});

test('an old stored row with control characters and html is cleaned again on the way to the screen', async ({
  page,
  shell,
}) => {
  // A row the app did not write now (an older version, or a damaged file): the ledger does not trust it.
  const dirty =
    'Old \u001b[31mRED\u001b[0m \u202Eevil\u202C <img src="http://evil.example/x.png"> done.';
  const c = await shell.store.create(
    { id: '00000000-0000-4000-8000-00000000c001', title: 'An old one', route: 'frapto/auto' },
    1_000,
  );
  await shell.store.append(
    {
      id: '00000000-0000-4000-8000-00000000e001',
      conversationId: c.id,
      role: 'user',
      text: 'old question',
      status: 'complete',
      createdAt: 1_001,
    },
    1_001,
  );
  await shell.store.append(
    {
      id: '00000000-0000-4000-8000-00000000e002',
      conversationId: c.id,
      role: 'answer',
      text: dirty,
      status: 'complete',
      createdAt: 1_002,
    },
    1_002,
  );
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto('/');
  await page.getByRole('button', { name: /^An old one/ }).click();
  const answer = answers(page).first();
  await expect(answer).toContainText('Old');
  await expect(answer).toContainText('RED');
  await expect(answer).toContainText('<img src="http://evil.example/x.png">'); // text, not an image
  const text = (await answer.locator('.fd-entry__body').textContent()) ?? '';
  expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  expect(text).not.toContain('[31m');
  await expect(answer.locator('img, a, script')).toHaveCount(0);
});
