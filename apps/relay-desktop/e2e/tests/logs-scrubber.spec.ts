// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { admin, fakeProvider } from '../support/admin';
import { test as relayTest, expect as relayExpect } from '../support/fixtures';
import { expect, test, type Page } from '@playwright/test';
import {
  connect,
  diagnostics,
  prepare,
  ready,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import { byId, logRows, mixedRows, outcomeCounts } from '../support/logsData';
import { healthDeep, mockRelay, TOKEN } from '../support/mockRelay';

async function open(
  page: Page,
  o: { theme?: Theme; lang?: Lang; width?: number; height?: number },
  logs: unknown[],
) {
  const lang = o.lang ?? 'en';
  await prepare(page, {
    theme: o.theme ?? 'light',
    lang,
    width: o.width ?? 1280,
    height: o.height ?? 860,
  });
  const relay = await mockRelay(page, {
    health: healthDeep,
    logs,
    handle: (c) => {
      const m = /^\/admin\/v1\/logs\/(.+)$/.exec(c.path);
      if (m && c.method === 'GET') {
        const row = byId(logs, decodeURIComponent(m[1] as string));
        return row
          ? { status: 200, body: row }
          : { status: 404, body: { error: { type: 'not_found', message: 'gone' } } };
      }
      return undefined;
    },
  });
  await page.goto('/');
  await connect(page, lang);
  await page.locator('.dash-keys, .fr-empty').first().waitFor();
  await page.evaluate(() => (location.hash = '#/logs'));
  await page.locator('.logs').waitFor();
  return relay;
}

const scrollY = async (page: Page, y: number) => {
  await page.evaluate((to) => window.scrollTo(0, to), y);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
};
const slider = (page: Page) => page.getByRole('slider');
const outcome = (page: Page, name: RegExp) => page.getByRole('radio', { name });
/** How many ticks of each kind the tape draws. */
const ticks = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll<SVGPathElement>('.logs-scrub__tick')].map((p) => [
        p.dataset['kind'],
        Number(p.dataset['ticks']),
      ]),
    ),
  );

const N = 2000;
const mix = mixedRows(N);
const want = outcomeCounts(mix);

test.describe('outcome filter and the tape-position scrubber', () => {
  test('the counts on the choices are the log as it is, and choosing one narrows the list and the tape', async ({
    page,
  }) => {
    await open(page, {}, mix);
    await page.locator('.log-row').first().waitFor();
    const fmt = (n: number) => n.toLocaleString('en-US');
    await expect(outcome(page, new RegExp(`^All ${fmt(N)}$`))).toBeVisible();
    await expect(outcome(page, new RegExp(`^Served ${fmt(want.ok)}$`))).toBeVisible();
    await expect(outcome(page, new RegExp(`^Fallback ${fmt(want.fallback)}$`))).toBeVisible();
    await expect(outcome(page, new RegExp(`^Failed ${fmt(want.failed)}$`))).toBeVisible();

    const all = await ticks(page);
    expect(all['failed']).toBeGreaterThan(0);
    expect(all['fallback']).toBeGreaterThan(0);
    expect(all['ok']).toBeGreaterThan(0);

    await outcome(page, /^Failed/).check();
    await expect(page.locator('.logs-count')).toHaveText(
      `Requests shown: ${fmt(want.failed)} of ${fmt(N)}`,
    );
    // every row in the window is a failure, and the tape has nothing but failures
    const kinds = await page
      .locator('.log-row')
      .evaluateAll((rs) => [...new Set(rs.map((r) => (r as HTMLElement).dataset['kind']))]);
    expect(kinds).toEqual(['failed']);
    await expect.poll(() => ticks(page)).toMatchObject({ ok: 0, fallback: 0 });
    expect((await ticks(page))['failed']).toBeGreaterThan(0);
    await expect(slider(page)).toHaveAttribute(
      'aria-valuetext',
      new RegExp(`of ${fmt(want.failed)}$`),
    );

    await outcome(page, /^Fallback/).check();
    await expect(page.locator('.logs-count')).toHaveText(
      `Requests shown: ${fmt(want.fallback)} of ${fmt(N)}`,
    );
    await outcome(page, /^All/).check();
    await expect(page.locator('.logs-count')).toHaveText(`Requests shown: ${fmt(N)}`);
    // choosing never puts anything in the address
    expect(page.url()).not.toMatch(/outcome|failed|target|token/i);
  });

  test('a filter that matches nothing says so, with a way back; the log stays as it was', async ({
    page,
  }) => {
    await open(
      page,
      {},
      logRows(20).map((r) => ({ ...(r as object), status: 200 })),
    );
    await page.locator('.log-row').first().waitFor();
    await page.getByRole('searchbox').fill('no-such-route');
    await expect(page.getByText('No request matches these filters')).toBeVisible();
    await expect(slider(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.locator('.log-row').first()).toBeVisible();
  });

  test('the scrubber is operated by the keyboard alone and the list follows it', async ({
    page,
  }) => {
    await open(page, {}, mix);
    await page.locator('.log-row').first().waitFor();
    const s = slider(page);
    await expect(s).toHaveAttribute('aria-orientation', 'vertical');
    await expect(s).toHaveAttribute('aria-valuenow', '1');
    await s.focus();
    await page.keyboard.press('ArrowDown');
    await expect(s).toHaveAttribute('aria-valuenow', '2');
    await page.keyboard.press('PageDown');
    await expect.poll(async () => Number(await s.getAttribute('aria-valuenow'))).toBeGreaterThan(5);
    await page.keyboard.press('End');
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(50_000);
    await expect
      .poll(async () => Number(await s.getAttribute('aria-valuenow')))
      .toBeGreaterThan(N - 60);
    await page.keyboard.press('Home');
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(s).toHaveAttribute('aria-valuenow', '1');
    await expect(s).toBeFocused();
  });

  test('clicking the tape goes to that place in the log', async ({ page }) => {
    await open(page, {}, mix);
    await page.locator('.log-row').first().waitFor();
    const box = (await page.locator('.logs-scrub').boundingBox()) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    expect(box.width).toBeGreaterThanOrEqual(10);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect
      .poll(async () => Number(await slider(page).getAttribute('aria-valuenow')))
      .toBeGreaterThan(N * 0.4);
    const at = Number(await slider(page).getAttribute('aria-valuenow'));
    expect(at).toBeLessThan(N * 0.6);
    // the row at the top of the screen is that request
    const first = await page.evaluate(() => {
      const li = [...document.querySelectorAll<HTMLElement>('.log-item')].find(
        (e) => e.getBoundingClientRect().bottom > 0,
      );
      return Number(li?.dataset['index']);
    });
    expect(Math.abs(first + 1 - at)).toBeLessThanOrEqual(2);
  });

  for (const [lang, width] of [
    ['en', 900],
    ['ja', 900],
    ['ja', 1280],
    ['en', 1280],
  ] as [Lang, number][]) {
    test(`the filter row wraps without breaking and the page does not scroll sideways (${lang}, ${width}px)`, async ({
      page,
    }) => {
      await open(page, { lang, width }, mix);
      await page.locator('.log-row').first().waitFor();
      await ready(page);
      const r = await page.evaluate(() => {
        const boxes = [
          ...document.querySelectorAll<HTMLElement>(
            '.logs-filters select, .logs-filters input[type="search"], .logs-filters .logs-check, .logs-outcome, .logs-live__actions button',
          ),
        ]
          .filter((e) => e.offsetParent !== null)
          .map((e) => ({ n: e.className || e.tagName, r: e.getBoundingClientRect() }));
        const overlaps: string[] = [];
        for (let i = 0; i < boxes.length; i++)
          for (let j = i + 1; j < boxes.length; j++) {
            const a = (boxes[i] as (typeof boxes)[0]).r;
            const b = (boxes[j] as (typeof boxes)[0]).r;
            if (
              a.left < b.right - 0.5 &&
              b.left < a.right - 0.5 &&
              a.top < b.bottom - 0.5 &&
              b.top < a.bottom - 0.5
            )
              overlaps.push(
                `${(boxes[i] as (typeof boxes)[0]).n} x ${(boxes[j] as (typeof boxes)[0]).n}`,
              );
          }
        const pane = document.querySelector('.logs-pane') as HTMLElement;
        const opt = [...document.querySelectorAll<HTMLElement>('.logs-outcome__opt')].map(
          (o) => o.scrollWidth <= o.clientWidth + 1,
        );
        return {
          overlaps,
          paneFits: pane.scrollWidth <= pane.clientWidth,
          docFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          optsFit: opt.every(Boolean),
          outcomeRight: (
            document.querySelector('.logs-outcome') as HTMLElement
          ).getBoundingClientRect().right,
          paneRight: pane.getBoundingClientRect().right,
        };
      });
      expect(r.overlaps).toEqual([]);
      expect(r.paneFits).toBe(true);
      expect(r.docFits).toBe(true);
      expect(r.optsFit).toBe(true);
      expect(r.outcomeRight).toBeLessThanOrEqual(r.paneRight + 0.5);
    });
  }

  for (const width of [900, 1280]) {
    test(`"Show new requests" appearing moves nothing above the list (${width}px)`, async ({
      page,
    }) => {
      const relay = await open(page, { width }, mix);
      await page.locator('.log-row').first().waitFor();
      const look = () =>
        page.evaluate(() => {
          const top = (s: string) =>
            Math.round(
              (document.querySelector(s) as HTMLElement).getBoundingClientRect().top * 10,
            ) / 10;
          return {
            head: top('.logs-head'),
            filters: top('.logs-filters'),
            outcome: top('.logs-outcome'),
            tail: top('.logs-tail'),
            list: top('.logs-list'),
            headH: (document.querySelector('.logs-head') as HTMLElement).getBoundingClientRect()
              .height,
          };
        });
      await page.getByRole('button', { name: 'Pause live updates' }).click();
      const before = await look();
      for (const id of ['n1', 'n2']) {
        relay.emit({
          seq: 9,
          ts: new Date().toISOString(),
          type: 'request.completed',
          data: {
            ...(logRows(1)[0] as object),
            id,
            route: `fresh-${id}`,
            received_at: new Date().toISOString(),
          },
        });
      }
      await expect(page.getByRole('button', { name: 'Show new requests (2)' })).toBeVisible();
      expect(await look()).toEqual(before);
    });
  }

  test('reading the log fails while the person is reading: the rows stay where they are, with a way to retry', async ({
    page,
  }) => {
    const relay = await open(page, {}, mix.slice(0, 300));
    await page.locator('.log-row').first().waitFor();
    await scrollY(page, 9_000);
    const at = () =>
      page.evaluate(() => {
        const li = [...document.querySelectorAll<HTMLElement>('.log-item')].find(
          (e) => e.getBoundingClientRect().top >= 0,
        ) as HTMLElement;
        return {
          id: li.querySelector<HTMLElement>('[data-log-id]')?.dataset['logId'],
          top: li.getBoundingClientRect().top,
        };
      });
    const before = await at();
    let fail = true;
    await page.route('**/admin/v1/logs?**', (r) =>
      fail
        ? r.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { type: 'internal', message: 'RAW-UPSTREAM-TEXT' } }),
          })
        : r.fallback(),
    );
    await relay.down();
    relay.up();
    const banner = page.locator('.fr-banner', { hasText: 'The log could not be updated' });
    await expect(banner).toBeVisible({ timeout: 40_000 });
    const after = await at();
    expect(after.id).toBe(before.id);
    expect(Math.abs(after.top - before.top)).toBeLessThan(1);
    expect(await page.locator('body').textContent()).not.toContain('RAW-UPSTREAM-TEXT');
    await expect(page.locator('.logs-listwrap')).toHaveAttribute('data-read-failed', 'true');
    fail = false;
    await page.getByRole('button', { name: 'Read the log again' }).click();
    await expect(banner).toHaveCount(0);
    await expect(page.locator('.logs-listwrap')).not.toHaveAttribute('data-read-failed', 'true');
  });

  for (const theme of ['light', 'dark'] as Theme[]) {
    for (const lang of ['en', 'ja'] as Lang[]) {
      test(`no axe violations with a filter on and the tape showing (${theme}/${lang})`, async ({
        page,
      }) => {
        await open(page, { theme, lang }, mix);
        await page.locator('.log-row').first().waitFor();
        await page.getByRole('radio', { name: lang === 'en' ? /^Failed/ : /^失敗/ }).check();
        await scrollY(page, 3_000);
        await ready(page);
        const r = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze();
        expect(
          r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
        ).toEqual([]);
        // with the outcome chosen for good, a reduced-motion person sees no animation either
        expect(await violations(page)).toEqual([]);
        const d = diagnostics(page, [TOKEN]);
        expect(d.leaked).toEqual([]);
        expect(d.pageErrors).toEqual([]);
        expect(d.consoleProblems).toEqual([]);
      });
    }
  }
});

// --- real relay: failures and fallbacks that really happened ----------------------------------

relayTest.use({
  relayExtra: `${fakeProvider('flaky', ['500', 'ok'], [])}
${fakeProvider('good', ['ok'], [])}
${fakeProvider('bad', ['500'], [])}
[[routes]]
name = "main"
targets = [{ model = "flaky/m" }, { model = "good/m" }]
[[routes]]
name = "broken"
targets = [{ model = "bad/m" }]
`,
});

relayTest(
  'real requests: the counts on the choices, the rows each shows and the tape agree with the relay',
  async ({ connected: page, relay }) => {
    relayTest.setTimeout(120_000);
    const ask = async (route: string) => {
      const r = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: route, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await r.text();
    };
    // one after another, so the flaky provider alternates: main is a fallback, then served
    for (let i = 0; i < 24; i++) await ask(i % 3 === 2 ? 'broken' : 'main');
    let logged: { status: number; attempts?: unknown[] }[] = [];
    await relayExpect
      .poll(
        async () => {
          logged = (await admin(relay, 'GET', '/logs?limit=1000')).json.requests as typeof logged;
          return logged.length;
        },
        { timeout: 30_000 },
      )
      .toBe(24);
    const truth = outcomeCounts(logged);
    relayExpect(truth.failed).toBe(8);
    relayExpect(truth.fallback).toBeGreaterThan(0);
    relayExpect(truth.ok).toBeGreaterThan(0);

    await page.goto('/#/logs');
    await page.locator('.log-row').first().waitFor();
    await relayExpect(outcome(page, new RegExp(`^Failed ${truth.failed}$`))).toBeVisible();
    await relayExpect(outcome(page, new RegExp(`^Fallback ${truth.fallback}$`))).toBeVisible();
    await relayExpect(outcome(page, new RegExp(`^Served ${truth.ok}$`))).toBeVisible();
    const drawn = await ticks(page);
    relayExpect(drawn['failed']).toBe(truth.failed);
    relayExpect(drawn['fallback']).toBe(truth.fallback);
    relayExpect(drawn['ok']).toBe(truth.ok);

    for (const [name, kind, n] of [
      [/^Failed/, 'failed', truth.failed],
      [/^Fallback/, 'fallback', truth.fallback],
      [/^Served/, 'ok', truth.ok],
    ] as const) {
      await outcome(page, name).check();
      await relayExpect(page.locator('.logs-count')).toHaveText(`Requests shown: ${n} of 24`);
      const kinds = await page
        .locator('.log-row')
        .evaluateAll((rs) => rs.map((r) => (r as HTMLElement).dataset['kind']));
      relayExpect(kinds).toHaveLength(n);
      relayExpect(new Set(kinds).size).toBe(1);
      const t = await ticks(page);
      relayExpect(t[kind]).toBe(n);
    }
    // the target menu lists what the relay really served with
    await outcome(page, /^All/).check();
    const targets = await page
      .getByRole('combobox', { name: 'Target' })
      .locator('option')
      .allTextContents();
    relayExpect(targets.some((x) => x.includes('good/m'))).toBe(true);
    const d = diagnostics(page, [relay.token]);
    relayExpect(d.leaked).toEqual([]);
    relayExpect(d.pageErrors).toEqual([]);
    relayExpect(page.url()).not.toContain(relay.token);
  },
);

relayTest(
  'real relay: the 40 failures older than the newest 260 requests are found by the outcome filter and by the search (review I2)',
  async ({ connected: page, relay }) => {
    relayTest.setTimeout(180_000);
    const ask = async (route: string) => {
      const r = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: route, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await r.text();
    };
    // the failures first (so they are the oldest), then 260 that did not fail, in small batches
    for (let i = 0; i < 40; i++) await ask('broken');
    for (let i = 0; i < 260; i += 10) {
      await Promise.all(Array.from({ length: 10 }, () => ask('main')));
    }
    await relayExpect
      .poll(
        async () =>
          ((await admin(relay, 'GET', '/logs?limit=1000')).json.requests as unknown[]).length,
        { timeout: 60_000 },
      )
      .toBe(300);

    await page.goto('/#/logs');
    await page.locator('.log-row').first().waitFor();
    await relayExpect(page.locator('.logs-count')).toHaveText('Requests shown: 100');
    // what the counts cover is said, because older requests are not loaded yet
    await relayExpect(page.locator('.logs-cover')).toContainText('newest 100 requests');
    await relayExpect(outcome(page, /^Failed 0$/)).toBeVisible();

    // any moment the screen says "no request matches" is a lie: watch for it
    await page.evaluate(() => {
      (window as unknown as Record<string, boolean>)['__nomatch'] = false;
      new MutationObserver(() => {
        if (document.body.textContent?.includes('No request matches')) {
          (window as unknown as Record<string, boolean>)['__nomatch'] = true;
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await outcome(page, /^Failed/).check();
    await relayExpect(page.locator('.logs-count')).toHaveText('Requests shown: 40 of 300');
    await relayExpect(outcome(page, /^All 300$/)).toBeVisible();
    await relayExpect(outcome(page, /^Failed 40$/)).toBeVisible();
    // the whole log is read: nothing left to say about coverage
    await relayExpect(page.locator('.logs-cover')).toHaveCount(0);

    // the same for the search, from the plain list
    await outcome(page, /^All/).check();
    await page.getByRole('searchbox').fill('broken');
    await relayExpect(page.locator('.logs-count')).toHaveText('Requests shown: 40 of 300');
    expect(
      await page.evaluate(() => (window as unknown as Record<string, boolean>)['__nomatch']),
    ).toBe(false);
    const d = diagnostics(page, [relay.token]);
    relayExpect(d.leaked).toEqual([]);
    relayExpect(d.pageErrors).toEqual([]);
  },
);
