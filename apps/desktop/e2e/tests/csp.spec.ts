// SPDX-License-Identifier: Apache-2.0
import { csp } from '../../csp';
import { securityViolations } from '../support/audit';
import { composer, expect, manualConnect, send, test } from '../support/fixtures';

test('the preview serves the strict policy of csp.ts, and the collector sees a real violation', async ({
  page,
  watch,
}) => {
  const res = await page.goto('/');
  expect(res?.headers()['content-security-policy']).toBe(csp);
  await expect(page.getByLabel('Relay address')).toBeVisible();
  expect(await securityViolations(page)).toEqual([]);

  // Control: an inline script is what the policy exists to refuse. If the collector stayed empty here it
  // would prove nothing below. The violation is then removed from the test's own tally on purpose.
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__ran = true';
    document.head.appendChild(s);
  });
  await expect.poll(() => securityViolations(page)).toHaveLength(1);
  expect((await securityViolations(page))[0]).toMatch(/^script-src/);
  expect(await page.evaluate(() => (window as unknown as { __ran?: boolean }).__ran)).toBe(
    undefined,
  );
  await expect.poll(() => watch.cspViolations.length).toBe(1);
  watch.cspViolations.splice(0);
});

test('no securitypolicyviolation during connect, send, stream, stop and delete', async ({
  page,
  rig,
}) => {
  await page.goto('/');
  await manualConnect(page, rig.relay);
  await expect(composer(page)).toBeVisible();

  // send + stream to the end
  rig.upstream.script([{ kind: 'text', text: 'First answer, complete.' }]);
  await send(page, 'one');
  await expect(page.locator('article[data-role="answer"]').first()).toContainText(
    'First answer, complete.',
  );

  // send + stream, then stop while the provider holds the stream open
  rig.upstream.script([{ kind: 'text', text: 'Second answer, held.', stallAfterChunks: 2 }]);
  await send(page, 'two');
  const stop = page.getByRole('button', { name: /^Disconnect/ });
  await expect(stop).toBeVisible();
  await expect(page.locator('article[data-role="answer"]').nth(1)).toBeVisible();
  await stop.click();
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  rig.upstream.releaseStalled();

  // delete the conversation
  await page.getByRole('button', { name: /^Delete: / }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('No conversations yet.')).toBeVisible();

  expect(await securityViolations(page)).toEqual([]);
});
