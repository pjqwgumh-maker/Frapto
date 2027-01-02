// SPDX-License-Identifier: Apache-2.0
import { answers, chatCalls, pagePosts } from '../support/calls';
import { gateway, type Failure } from '../support/gateway';
import { composer, expect, send, test } from '../support/fixtures';
import { shoot } from '../support/shoot';

/** The text a request handed to the model, as one string (roles and contents). */
const sentText = (r: { body: unknown } | undefined) => JSON.stringify(r?.body ?? null);

const UNKNOWN_SENTENCE =
  'The result is unknown: the request may have been handled, and billed. It was not sent again automatically.';

test('a stream cut midway keeps the partial text, shows a cut cord and is not retried', async ({
  web: page,
  rig,
  watch,
}) => {
  // The provider breaks the connection after the role chunk and two pieces ("part1", "part2").
  rig.upstream.script([{ kind: 'drop', afterChunks: 3 }]);
  await send(page, 'first line');

  const answer = answers(page).first();
  const cord = answer.locator('[data-state="partial"]');
  await expect(cord).toBeVisible();
  await expect(cord).toContainText('Cut off');
  // What arrived is kept, as text.
  await expect(answer).toContainText('part1part2');
  // The cord is the cut drawing (a cross where the line stops), never the unbroken one, and never "complete".
  await expect(cord.locator('[data-part="break"]')).toHaveCount(1);
  await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
  await expect(answer.locator('[data-state="unknown"]')).toHaveCount(0);
  await expect(answer).toContainText('The connection dropped before the answer was finished.');
  await expect(answer).toContainText('Not sent as context');
  // It still says where it came from.
  await expect(answer.locator('.fd-stamp')).toContainText('up/m');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

  // Not retried: the page made one POST, the provider was asked once. (A retry would have come before the
  // state above could be final.)
  expect(pagePosts(watch)).toHaveLength(1);
  await expect.poll(() => chatCalls(rig.upstream).length).toBe(1);

  // Excluded from the next request: only the new line goes out, not the cut exchange.
  rig.upstream.script([{ kind: 'text', text: 'A whole answer.' }]);
  await send(page, 'second line');
  await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
  const calls = chatCalls(rig.upstream);
  expect(calls).toHaveLength(2);
  const second = sentText(calls[1]);
  expect(second).toContain('second line');
  expect(second).not.toContain('first line');
  expect(second).not.toContain('part1');
  expect(pagePosts(watch)).toHaveLength(2);
  // The cut answer is still cut and still on screen.
  await expect(answers(page).first().locator('[data-state="partial"]')).toBeVisible();
  await expect(answers(page).first()).toContainText('part1part2');

  await shoot(page, 'outcome-partial', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
});

// What a gateway in front of the relay (or the network) can do to an answer that the relay did give.
const FAILURES: { name: string; failure: Failure }[] = [
  { name: '504', failure: { kind: 'status', status: 504 } },
  { name: '502', failure: { kind: 'status', status: 502 } },
  { name: '408', failure: { kind: 'status', status: 408 } },
  { name: 'network error', failure: { kind: 'network' } },
];

for (const { name, failure } of FAILURES) {
  const title =
    name === '504'
      ? 'a 504 shows unknown outcome and the next message does not carry that exchange'
      : `a ${name} is also unknown outcome: never sent again, and the next message does not carry that exchange`;
  test(title, async ({ web: page, rig, watch }) => {
    const gw = await gateway(page, rig, { failures: [failure, undefined] });
    rig.upstream.script([{ kind: 'text', text: 'The relay did answer this one.' }]);
    await send(page, 'first line');

    const answer = answers(page).first();
    const cord = answer.locator('[data-state="unknown"]');
    await expect(cord).toBeVisible();
    await expect(cord).toContainText('Result unknown');
    await expect(cord.locator('[data-part="query"]')).toHaveCount(1); // the dashed line with a question mark
    await expect(answer).toContainText(UNKNOWN_SENTENCE);
    await expect(answer).toContainText('Not sent as context');
    // Not shown as failed or complete (by word, by state or by drawing).
    await expect(answer.locator('[data-state="failed"]')).toHaveCount(0);
    await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
    await expect(answer.locator('[data-state="partial"]')).toHaveCount(0);
    await expect(answer).not.toContainText('Failed');
    await expect(answer).not.toContainText('Complete');
    await expect(answer).not.toContainText('did answer this one'); // the lost answer is not conjured up
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

    // One POST left the page, one reached the relay's provider (the work was done; that is why it is
    // unknown and not failed), and nothing was sent again.
    expect(gw.calls.map((c) => c.answered)).toHaveLength(1);
    expect(pagePosts(watch)).toHaveLength(1);
    await expect.poll(() => chatCalls(rig.upstream).length).toBe(1);

    // The next message: the relay gets the new line alone, and the unknown exchange stays on screen.
    await send(page, 'second line');
    await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
    const calls = chatCalls(rig.upstream);
    expect(calls).toHaveLength(2);
    const second = sentText(calls[1]);
    expect(second).toContain('second line');
    expect(second).not.toContain('first line');
    expect(second).not.toContain('did answer this one');
    expect(pagePosts(watch)).toHaveLength(2);
    await expect(answers(page).first().locator('[data-state="unknown"]')).toBeVisible();

    if (name === '504') {
      await shoot(page, 'outcome-unknown', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
    }
  });
}

test('a request that never reached the relay is unknown as well, and is not sent again', async ({
  web: page,
  rig,
  watch,
}) => {
  // The call dies before the relay sees it. The page cannot tell this from "the relay did the work and the
  // answer was lost", so it says unknown and leaves the decision to the person.
  const gw = await gateway(page, rig, {
    failures: [{ kind: 'network', forward: false }, undefined],
  });
  await send(page, 'first line');
  const answer = answers(page).first();
  await expect(answer.locator('[data-state="unknown"]')).toBeVisible();
  await expect(answer).toContainText(UNKNOWN_SENTENCE);
  expect(pagePosts(watch)).toHaveLength(1);
  expect(gw.calls).toHaveLength(1);
  expect(chatCalls(rig.upstream)).toHaveLength(0);
  // Sending the same line again is the person's choice, and it is a new request.
  rig.upstream.script([{ kind: 'text', text: 'Now it went through.' }]);
  await send(page, 'first line');
  await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
  expect(pagePosts(watch)).toHaveLength(2);
  expect(chatCalls(rig.upstream)).toHaveLength(1);
});

// Answers the relay itself gives (rate limited, internal error, every target failed): the outcome is known,
// so the turn FAILED (not unknown), nothing is sent again, and it is not an access problem (no auth banner,
// the composer stays usable).
for (const status of [429, 500, 503] as const) {
  test(`a ${status} from the relay is a failed answer, sent once, and is not shown as an access problem`, async ({
    web: page,
    rig,
    watch,
  }) => {
    const gw = await gateway(page, rig, {
      failures: [{ kind: 'status', status, forward: false }, undefined],
    });
    rig.upstream.script([{ kind: 'text', text: 'Second line answered.' }]);
    await send(page, 'first line');

    const answer = answers(page).first();
    await expect(answer.locator('[data-state="failed"]')).toBeVisible();
    await expect(answer).toContainText('Failed');
    await expect(answer.locator('[data-state="unknown"]')).toHaveCount(0);
    await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
    await expect(page.getByText('Relay did not accept the last message.')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
    await expect(composer(page)).toBeEnabled();
    expect(pagePosts(watch)).toHaveLength(1);
    expect(gw.calls).toHaveLength(1);
    expect(chatCalls(rig.upstream)).toHaveLength(0);

    await send(page, 'second line');
    await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
    expect(pagePosts(watch)).toHaveLength(2);
    expect(chatCalls(rig.upstream)).toHaveLength(1);
  });
}

test('an upstream 429 comes back through the real relay as one failed answer, and the page sends once', async ({
  web: page,
  rig,
  watch,
}) => {
  rig.upstream.script([
    { kind: 'http_error', status: 429, body: { error: { message: 'slow down' } } },
  ]);
  await send(page, 'first line');
  const answer = answers(page).first();
  await expect(answer.locator('[data-state="failed"]')).toBeVisible();
  await expect(answer.locator('[data-state="unknown"]')).toHaveCount(0);
  await expect(page.getByText('Relay did not accept the last message.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  // The page sent one request. (What the relay does with its own providers is the relay's business.)
  expect(pagePosts(watch)).toHaveLength(1);
  // And it stays one: nothing on the page sends it again.
  await expect(answer.locator('[data-state="failed"]')).toBeVisible();
  expect(pagePosts(watch)).toHaveLength(1);
});

test('stop ends the wait, keeps the text so far and says the relay may still finish', async ({
  web: page,
  rig,
  watch,
}) => {
  rig.upstream.script([
    { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
  ]);
  await send(page, 'first line');
  const answer = answers(page).first();
  await expect(answer).toContainText('BBBB');
  await expect(answer.locator('[data-state="streaming"]')).toBeVisible();

  const stop = page.getByRole('button', { name: /^Disconnect/ });
  // The key says what it does, and that it only stops the waiting.
  await expect(stop).toHaveAccessibleName(/Stops waiting only/);
  await stop.click();

  const cord = answer.locator('[data-state="stopped"]');
  await expect(cord).toBeVisible();
  await expect(cord).toContainText('Stopped');
  await expect(cord.locator('[data-part="break"]')).toHaveCount(1);
  await expect(answer).toContainText('AAAA BBBB');
  await expect(answer).not.toContainText('DDDD');
  await expect(answer).toContainText('Relay may have kept working');
  await expect(answer).toContainText('the request may still be billed');
  await expect(answer).toContainText('Not sent as context');
  await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await expect(composer(page)).toBeEnabled();

  // The provider lets go of the held stream. Nothing arrives late into a stopped answer.
  rig.upstream.releaseStalled();
  await chatCalls(rig.upstream)[0]!.closed;
  await expect(answer.locator('[data-state="stopped"]')).toBeVisible();
  await expect(answer).not.toContainText('DDDD');
  await expect(answer.locator('[data-state="complete"]')).toHaveCount(0);
  expect(pagePosts(watch)).toHaveLength(1);

  // Excluded from the next request.
  rig.upstream.script([{ kind: 'text', text: 'Fine.' }]);
  await send(page, 'second line');
  await expect(answers(page).nth(1).locator('[data-state="complete"]')).toBeVisible();
  const second = sentText(chatCalls(rig.upstream)[1]);
  expect(second).toContain('second line');
  expect(second).not.toContain('first line');
  expect(second).not.toContain('AAAA');

  await shoot(page, 'outcome-stopped', { themes: ['light', 'dark'], langs: ['en', 'ja'] });
});

test('Escape disconnects the same way as the key', async ({ web: page, rig }) => {
  rig.upstream.script([
    { kind: 'text', text: 'AAAA BBBB CCCC DDDD', chunks: 4, stallAfterChunks: 3 },
  ]);
  await send(page, 'first line');
  await expect(answers(page).first()).toContainText('BBBB');
  await composer(page).press('Escape');
  await expect(answers(page).first().locator('[data-state="stopped"]')).toBeVisible();
  rig.upstream.releaseStalled();
});
