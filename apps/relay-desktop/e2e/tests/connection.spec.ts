// SPDX-License-Identifier: Apache-2.0
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { admin, fakeProvider } from '../support/admin';
import { expect, installTauriShim, manualConnect, test } from '../support/fixtures';
import { baseConfig, freePort } from '../support/relay';
import { serveDist } from '../support/staticServer';

const LOST = 'The connection to Relay was lost.';

test.describe('desktop mode (Tauri shim reads the real relay.json)', () => {
  test('relay killed: banner, stale data kept, mutations off, back by itself after a restart', async ({
    page,
    context,
    relay,
    watch,
  }) => {
    await installTauriShim(context, relay);
    await page.goto('/#/providers');
    await expect(page.getByRole('heading', { level: 1, name: 'Providers' })).toBeVisible();
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();

    await relay.kill();
    await expect(page.locator('.fr-banner').getByText(LOST)).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('main')).toHaveAttribute('data-stale', 'true');
    await expect(page.getByText('Disconnected', { exact: true })).toBeVisible();
    // the last values stay on screen, mutations are off
    await expect(
      page.getByRole('button', { name: 'Add your first provider' }).first(),
    ).toBeDisabled();

    // it comes back as another process with a new token: the page re-reads relay.json
    // meanwhile somebody edits the file by hand (events are not replayed after a reconnect)
    await relay.editConfigFile(baseConfig(relay.port, fakeProvider('late', ['ok'], [])));
    await relay.restart();
    watch.secret(relay.token, 'token');
    await expect(page.locator('.fr-banner').getByText(LOST)).toBeHidden({ timeout: 20_000 });
    await expect(page.locator('main')).not.toHaveAttribute('data-stale', 'true');
    // the REST state was read again: the provider written meanwhile is on screen
    await expect(page.getByRole('listitem', { name: /^late/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add a provider' }).first()).toBeEnabled();
  });

  test('no relay at start: the relay_missing gate, then Start Relay finds it', async ({
    page,
    context,
    relay,
    watch,
  }) => {
    await relay.kill();
    rmSync(relay.discoveryPath); // the Rust command rejects with relay_missing
    await installTauriShim(context, relay);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Relay was not found' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start Relay' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);

    await relay.restart();
    watch.secret(relay.token, 'token');
    await page.getByRole('button', { name: 'Start Relay' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
  });

  test('stale relay.json (killed, file left behind): gate, then recovery', async ({
    page,
    context,
    relay,
    watch,
  }) => {
    await relay.kill(); // relay.json still names a dead port, as after a crash
    await installTauriShim(context, relay);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Relay was not found' })).toBeVisible();
    await relay.restart();
    watch.secret(relay.token, 'token');
    await page.getByRole('button', { name: 'Start Relay' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  });

  test('relay killed and relay.json gone: Try again twice ends at the relay_missing gate', async ({
    page,
    context,
    relay,
  }) => {
    await installTauriShim(context, relay);
    await page.goto('/#/providers');
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    await relay.kill();
    rmSync(relay.discoveryPath); // the Rust command now rejects with relay_missing
    await expect(page.locator('.fr-banner').getByText(LOST)).toBeVisible({ timeout: 10_000 });
    const nav = page.getByRole('navigation', { name: 'Main' });
    const retry = page.getByRole('button', { name: 'Try again' });
    await retry.click();
    // one miss is not enough: the stale picture stays, marked stale
    await expect(page.locator('main')).toHaveAttribute('data-stale', 'true');
    await expect(nav).toBeVisible();
    await expect(async () => {
      if (await retry.isVisible()) await retry.click();
      await expect(page.getByRole('heading', { name: 'Relay was not found' })).toBeVisible({
        timeout: 1500,
      });
    }).toPass({ timeout: 15_000 });
    await expect(nav).toHaveCount(0);
  });

  test('a real rotated token that the page keeps reading from a stale relay.json: auth_failed gate, then recovery', async ({
    page,
    context,
    relay,
    watch,
  }) => {
    await installTauriShim(context, relay);
    await page.goto('/#/logs');
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    const oldFile = readFileSync(relay.discoveryPath, 'utf8');
    const oldToken = relay.token;
    watch.secret(oldToken, 'token');
    // The relay rewrites relay.json when it rotates; right after, a stale copy is put back, so
    // the page reads the refused token. If the page was quicker and already took the new one,
    // rotate again: the next rotation makes that token stale too.
    const head = page.getByRole('heading', { name: 'The token was refused' });
    let newFile = '';
    await expect(async () => {
      await relay.rotateToken(); // the relay now refuses every earlier token (401)
      watch.secret(relay.token, 'token');
      newFile = JSON.stringify({ ...JSON.parse(oldFile), token: relay.token });
      writeFileSync(relay.discoveryPath, oldFile, { mode: 0o600 });
      await expect(head).toBeVisible({ timeout: 4000 });
    }).toPass({ timeout: 40_000 });
    const gate = page.getByRole('button', { name: 'Read the connection details again' });
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
    // the file is fixed again: the gate lets the page read it and the shell comes back
    writeFileSync(relay.discoveryPath, newFile, { mode: 0o600 });
    await gate.click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    expect(watch.requests.some((q) => q.auth === `Bearer ${oldToken}`)).toBe(true);
    expect(watch.requests.at(-1)?.auth === `Bearer ${relay.token}`).toBe(true);
  });

  test('token rotation: the page reads the new token and reconnects without a reload', async ({
    page,
    context,
    relay,
    watch,
  }) => {
    await installTauriShim(context, relay);
    await page.goto('/#/logs');
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    const oldToken = relay.token;
    await relay.rotateToken();
    expect(relay.token).not.toBe(oldToken);
    watch.secret(oldToken, 'token');
    watch.secret(relay.token, 'token');
    // either it re-reads by itself, or the gate offers to; both must end online with the new token
    const gate = page.getByRole('button', { name: 'Read the connection details again' });
    await expect(async () => {
      if (await gate.isVisible()) await gate.click();
      await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
      await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
    }).toPass({ timeout: 20_000 });
    // what happens next needs the new token: a provider written by someone else shows up
    // (config.reloaded event -> REST refetch) and the requests carry the new token
    const r = await admin(relay, 'POST', '/providers', {
      body: { id: 'after', type: 'fake', fake: { script: ['ok'], models: ['m'] } },
    });
    expect(r.status).toBe(201);
    await page.goto('/#/providers');
    await expect(page.getByRole('listitem', { name: /^after/ })).toBeVisible();
    const mine = watch.requests.filter((q) => q.url.includes('/admin/v1/providers'));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.at(-1)?.auth).toBe(`Bearer ${relay.token}`);
    expect(watch.requests.some((q) => q.auth === `Bearer ${oldToken}`)).toBe(true); // before the rotation
  });
});

test.describe('web mode (manual form)', () => {
  test('a wrong token: the gate says so and the right token gets in', async ({ page, relay }) => {
    await page.goto('/');
    await page.getByLabel('Relay address').fill(relay.baseUrl);
    await page.getByLabel('Token', { exact: true }).fill('not-the-token-0123456789');
    await page.getByRole('button', { name: 'Connect to Relay' }).click();
    await expect(page.getByRole('heading', { name: 'The token was refused' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
    expect(await page.content()).not.toContain('not-the-token-0123456789');
    // the address typed before is still in the field
    await expect(page.getByLabel('Relay address')).toHaveValue(relay.baseUrl);
    await page.getByLabel('Token', { exact: true }).fill(relay.token);
    await page.getByRole('button', { name: 'Connect to Relay' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  });

  test('relay killed and restarted (new token): the old token is refused, a new one recovers', async ({
    connected: page,
    relay,
    watch,
  }) => {
    await relay.kill();
    await expect(page.locator('.fr-banner').getByText(LOST)).toBeVisible({ timeout: 10_000 });
    await relay.restart();
    watch.secret(relay.token, 'token');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'The token was refused' })).toBeVisible({
      timeout: 20_000,
    });
    // the address typed before is still in the field
    await expect(page.getByLabel('Relay address')).toHaveValue(relay.baseUrl);
    await page.getByLabel('Token', { exact: true }).fill(relay.token);
    await page.getByRole('button', { name: 'Connect to Relay' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.getByText('Connected', { exact: true }).first()).toBeVisible();
  });

  test('token rotation in manual mode ends at the token gate', async ({
    connected: page,
    relay,
    watch,
  }) => {
    watch.secret(relay.token, 'token');
    await relay.rotateToken();
    watch.secret(relay.token, 'token');
    await expect(page.getByRole('heading', { name: 'The token was refused' })).toBeVisible({
      timeout: 20_000,
    });
    // the address typed before is still in the field
    await expect(page.getByLabel('Relay address')).toHaveValue(relay.baseUrl);
    await page.getByLabel('Token', { exact: true }).fill(relay.token);
    await page.getByRole('button', { name: 'Connect to Relay' }).click();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  });

  test('no relay at the address: relay_missing gate with the form', async ({ page }) => {
    const dead = await freePort();
    await page.goto('/');
    await page.getByLabel('Relay address').fill(`http://127.0.0.1:${dead}`);
    await page.getByLabel('Token', { exact: true }).fill('whatever-0123456789');
    await page.getByRole('button', { name: 'Connect to Relay' }).click();
    await expect(page.getByRole('heading', { name: 'Relay was not found' })).toBeVisible();
  });

  test('foreign origin: the UI served from another port cannot talk to the relay', async ({
    page,
    relay,
  }) => {
    const port = await freePort();
    const server = await serveDist(port);
    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      await manualConnect(page, relay);
      // the relay answers 403 forbidden_origin without CORS headers: the browser hides the reason, so the UI probes with no-cors
      await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: 'Relay answered but refused this page' }),
      ).toBeVisible();
      await expect(page.getByText(`http://127.0.0.1:${port}`, { exact: true })).toBeVisible();
      await expect(page.getByText(/server\.allowed_origins/)).toBeVisible();
      const direct = await fetch(`${relay.baseUrl}/admin/v1/health`, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      expect(direct.status).toBe(403);
      expect((await direct.json()).error.type).toBe('forbidden_origin');
    } finally {
      server.close();
    }
  });
});
