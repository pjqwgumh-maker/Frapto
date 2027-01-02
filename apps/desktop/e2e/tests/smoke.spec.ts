// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { measure } from '../support/measure';
import { composer, expect, send, test } from '../support/fixtures';
import { MINIMUM_MATRIX, shoot } from '../support/shoot';

test('connects to a real relay and sends one message to the fake upstream', async ({
  web: page,
  rig,
}) => {
  rig.upstream.script([{ kind: 'text', text: 'Hello from the fake upstream.' }]);

  await expect(composer(page)).toBeVisible();
  await send(page, 'Say hello to the ledger');

  const answer = page.locator('article[data-role="answer"]');
  await expect(answer).toContainText('Hello from the fake upstream.');
  await expect(answer.locator('[data-state="complete"]').first()).toBeVisible();
  // The ledger's own entry for what was typed.
  await expect(page.locator('article[data-role="user"]')).toContainText('Say hello to the ledger');

  // Exactly one call reached the provider, carrying the typed line, and never the relay token
  // (the relay talks to the upstream with the provider's key, not with its own token).
  const chat = rig.upstream.requests.filter((r) => r.path === '/v1/chat/completions');
  expect(chat).toHaveLength(1);
  expect(JSON.stringify(chat[0]?.body)).toContain('Say hello to the ledger');
  expect(JSON.stringify(chat[0]?.headers)).not.toContain(rig.relay.token);

  // Nothing scrolls sideways at the two widths the design is judged at.
  for (const width of [900, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    expect((await measure(page)).hscroll, `at ${width}px`).toEqual([]);
  }
});

test('shoot writes one PNG per theme, language and width and keeps the conversation on screen', async ({
  web: page,
  rig,
}) => {
  rig.upstream.script([{ kind: 'text', text: 'An answer to photograph.' }]);
  await send(page, 'Photograph this');
  await expect(page.locator('article[data-role="answer"]')).toContainText(
    'An answer to photograph.',
  );

  const paths: string[] = [];
  for (const [theme, lang, width] of MINIMUM_MATRIX) {
    paths.push(
      ...(await shoot(page, 'e2e-smoke', {
        themes: [theme],
        langs: [lang],
        widths: [width],
      })),
    );
  }
  expect(paths.map((p) => p.split('/').pop())).toEqual([
    'e2e-smoke-light-en-1280.png',
    'e2e-smoke-dark-ja-1280.png',
    'e2e-smoke-light-ja-900.png',
  ]);
  for (const p of paths) {
    expect(existsSync(p)).toBe(true);
    // A PNG: its signature, and more than a blank page's worth of bytes.
    const bytes = readFileSync(p);
    expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect(bytes.length).toBeGreaterThan(5_000);
  }
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  // The language was changed with the screen's own key: the answer is still there.
  await expect(page.locator('article[data-role="answer"]')).toContainText(
    'An answer to photograph.',
  );
});
