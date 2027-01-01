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
import { logRows } from '../support/logsData';
import { healthDeep, mockRelay, TOKEN } from '../support/mockRelay';

/** The most rows the window may ever put in the DOM: what the screen is tall enough for, plus overscan. */
const DOM_CAP = 48;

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
  const relay = await mockRelay(page, { health: healthDeep, logs });
  await page.goto('/');
  await connect(page, lang);
  await page.locator('.dash-keys, .fr-empty').first().waitFor();
  await page.evaluate(() => (location.hash = '#/logs'));
  await page.locator('.log-row').first().waitFor();
  return relay;
}

const rows = (page: Page) => page.locator('.log-row');
const held = async (page: Page) =>
  Number(((await page.locator('.logs-count').textContent()) ?? '').replace(/\D/g, ''));
const scrollY = async (page: Page, y: number) => {
  await page.evaluate((to) => window.scrollTo(0, to), y);
  // two frames: the scroll event, then the render it asks for
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
};
const rowH = (page: Page) =>
  page.evaluate(() =>
    parseFloat(
      getComputedStyle(document.querySelector('.logs-list') as Element).getPropertyValue(
        '--log-row-h',
      ),
    ),
  );

/** The parts of the viewport that lie over the list and are covered by no rendered row. */
const gaps = (page: Page) =>
  page.evaluate(() => {
    const list = (document.querySelector('.logs-list') as HTMLElement).getBoundingClientRect();
    const lo = Math.max(0, list.top + 1); // inside the 1px border
    const hi = Math.min(window.innerHeight, list.bottom - 1);
    const spans = [...document.querySelectorAll('.log-item')]
      .map((li) => li.getBoundingClientRect())
      .map((r) => [r.top, r.bottom] as const)
      .sort((a, b) => a[0] - b[0]);
    const holes: [number, number][] = [];
    let at = lo;
    for (const [t, b] of spans) {
      if (b <= at) continue;
      if (t > at + 0.5) holes.push([at, Math.min(t, hi)]);
      at = Math.max(at, b);
      if (at >= hi) break;
    }
    if (at < hi - 0.5) holes.push([at, hi]);
    return holes.filter(([a, b]) => b - a > 0.5);
  });

test.describe('windowed log list (mock relay, 2000 rows)', () => {
  test('puts a small window of 2000 rows in the DOM, each exactly one row high', async ({
    page,
  }) => {
    await open(page, {}, logRows(2000));
    const n = await rows(page).count();
    expect(n).toBeGreaterThan(8);
    expect(n).toBeLessThanOrEqual(DOM_CAP);
    expect(await held(page)).toBe(2000);
    const h = await rowH(page);
    expect(h).toBe(56);
    const m = await page.evaluate(() => {
      const list = document.querySelector('.logs-list') as HTMLElement;
      return {
        listH: Math.round(list.getBoundingClientRect().height),
        items: [...document.querySelectorAll('.log-item')].map(
          (li) => li.getBoundingClientRect().height,
        ),
        size: (document.querySelector('.log-item') as HTMLElement).getAttribute('aria-setsize'),
      };
    });
    expect(m.listH).toBe(2000 * 56 + 2); // the whole list's height (and its 1px borders): the scroll bar is honest
    expect(new Set(m.items)).toEqual(new Set([56]));
    expect(m.size).toBe('2000');
  });

  test('scroll anywhere and the viewport is never blank', async ({ page }) => {
    await open(page, {}, logRows(2000));
    const max = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    for (const y of [0, 300, 5000, 31_337, 77_777, max, 1200, 0, max - 1, 64_000]) {
      await scrollY(page, y);
      expect(await gaps(page), `blank band at scrollY=${y}`).toEqual([]);
      expect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
    }
  });

  test('rows carry their position in the whole list as the window moves', async ({ page }) => {
    await open(page, {}, logRows(2000));
    await scrollY(page, 56 * 1000 + 300);
    const pos = await page.evaluate(() =>
      [...document.querySelectorAll('.log-item')].map((li) => [
        Number(li.getAttribute('aria-posinset')),
        Number(li.getAttribute('aria-setsize')),
        Number((li as HTMLElement).dataset['index']),
      ]),
    );
    expect(pos.length).toBeGreaterThan(8);
    for (const [p, s, i] of pos) {
      expect(s).toBe(2000);
      expect(p).toBe((i as number) + 1);
    }
    expect(pos.some(([p]) => (p as number) > 990 && (p as number) < 1040)).toBe(true);
  });

  test('keyboard alone reaches both ends; the row is rendered, in view, and ringed at 2px', async ({
    page,
  }) => {
    await open(page, {}, logRows(2000));
    await page.locator('.log-row[tabindex="0"]').focus();
    await page.keyboard.press('End');
    const last = page.locator('.log-row:focus');
    await expect(last).toHaveCount(1);
    await expect(last.locator('xpath=..')).toHaveAttribute('aria-posinset', '2000');
    const box = await page.evaluate(() => {
      const r = (document.activeElement as HTMLElement).getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, vh: innerHeight };
    });
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(box.vh + 1);
    const ring = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement as Element);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
    });
    expect(ring).toEqual({ style: 'solid', width: 2 });
    expect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
    expect(await gaps(page)).toEqual([]);

    await page.keyboard.press('Home');
    await expect(page.locator('.log-row:focus').locator('xpath=..')).toHaveAttribute(
      'aria-posinset',
      '1',
    );
    // a screen at a time (the rows in view, less one), then back up by row
    const step = await page.evaluate(() => {
      const item = document.querySelector('.log-item') as HTMLElement;
      return Math.max(1, Math.floor(innerHeight / item.getBoundingClientRect().height) - 1);
    });
    expect(step).toBeGreaterThan(1);
    for (let i = 0; i < 30; i++) await page.keyboard.press('PageDown');
    await expect(page.locator('.log-row:focus').locator('xpath=..')).toHaveAttribute(
      'aria-posinset',
      String(1 + 30 * step),
    );
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp');
    await expect(page.locator('.log-row:focus').locator('xpath=..')).toHaveAttribute(
      'aria-posinset',
      String(1 + 30 * step - 5),
    );
    expect(await gaps(page)).toEqual([]);
    expect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
  });

  test('the focused row survives being scrolled far out of the window, and Tab still finds the list', async ({
    page,
  }) => {
    await open(page, {}, logRows(2000));
    await page.locator('.log-row').nth(2).focus();
    const id = await page.evaluate(() => (document.activeElement as HTMLElement).dataset['logId']);
    await scrollY(page, 56 * 1500);
    expect(
      await page.evaluate(() => (document.activeElement as HTMLElement).dataset['logId']),
    ).toBe(id);
    expect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
    // one tab stop in the whole list, and it is in the DOM
    expect(await page.locator('.log-row[tabindex="0"]').count()).toBe(1);
  });

  test('new requests wait behind the button and do not move what is on screen', async ({
    page,
  }) => {
    const relay = await open(page, {}, logRows(1500));
    await scrollY(page, 56 * 400 + 20);
    const look = () =>
      page.evaluate(() => {
        const r = [...document.querySelectorAll<HTMLElement>('.log-item')].find(
          (li) => li.getBoundingClientRect().top >= 0,
        ) as HTMLElement;
        return {
          id: r.querySelector<HTMLElement>('[data-log-id]')?.dataset['logId'],
          top: r.getBoundingClientRect().top,
        };
      });
    const before = await look();
    const ev = (id: string) => ({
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
    for (const id of ['n1', 'n2', 'n3']) relay.emit(ev(id));
    await expect(page.getByRole('button', { name: 'Show new requests (3)' })).toBeVisible();
    expect(await look()).toEqual(before);
    expect(await held(page)).toBe(1500);
    // (a real click scrolls the button into view, which is the page going back up: that
    // releases the rows by itself. Click without scrolling to test the button's own path.)
    await page
      .getByRole('button', { name: 'Show new requests (3)' })
      .evaluate((b) => (b as HTMLElement).click());
    await expect(rows(page).first()).toContainText('fresh-n');
    await expect.poll(() => held(page)).toBe(1503);
  });

  for (const lang of ['en', 'ja'] as const) {
    for (const width of [900, 1280, 1600]) {
      test(`taking focus or pressing on a row does not move the list, so the click lands (${lang}, ${width}px)`, async ({
        page,
      }) => {
        await open(page, { lang, width }, logRows(60));
        const top = () =>
          page.evaluate(
            () => (document.querySelector('.logs-list') as HTMLElement).getBoundingClientRect().top,
          );
        const before = await top();
        // the top edge of a row is where a shifted list would lose the click
        const at = await page.evaluate(() => {
          const r = document.querySelectorAll('.log-item')[3]?.getBoundingClientRect() as DOMRect;
          return {
            x: r.left + r.width / 2,
            y: r.top + 3,
            id: document.querySelectorAll<HTMLElement>('.log-row')[3]?.dataset['logId'],
          };
        });
        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        expect(Math.abs((await top()) - before)).toBeLessThan(0.5);
        await page.mouse.up();
        await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#/logs/${at.id}`);
      });

      test(`a fixed row holds its content, and long names are cut with a title (${lang}, ${width}px)`, async ({
        page,
      }) => {
        await open(page, { lang, width }, logRows(60));
        const h = await rowH(page);
        expect(h).toBe(width === 900 ? 80 : 56);
        for (const y of [0, h * 10]) {
          await scrollY(page, y);
          const bad = await page.evaluate(() => {
            const out: string[] = [];
            for (const li of document.querySelectorAll<HTMLElement>('.log-item')) {
              const box = li.getBoundingClientRect();
              const btn = li.querySelector<HTMLElement>('.log-row') as HTMLElement;
              if (Math.abs(box.height - parseFloat(getComputedStyle(li).blockSize)) > 0.5)
                out.push('li height');
              if (btn.scrollWidth > btn.clientWidth + 1)
                out.push(`row wider than itself: ${btn.dataset['logId']}`);
              for (const c of btn.children) {
                const r = c.getBoundingClientRect();
                if (r.top < box.top - 1 || r.bottom > box.bottom + 1)
                  out.push(
                    `${c.className} outside its row (${r.top - box.top}..${r.bottom - box.top} of ${box.height})`,
                  );
              }
            }
            return out;
          });
          expect(bad).toEqual([]);
        }
        // a cell that is cut says so, and has the whole text in its title
        await scrollY(page, 0);
        const cut = await page.evaluate(() => {
          const out: { title: string; text: string; ellipsis: string; nowrap: string }[] = [];
          for (const c of document.querySelectorAll<HTMLElement>(
            '.log-row__route, .log-row__target, .log-row__why',
          )) {
            if (c.scrollWidth > c.clientWidth + 1) {
              const cs = getComputedStyle(c);
              out.push({
                title: c.title,
                text: c.textContent ?? '',
                ellipsis: cs.textOverflow,
                nowrap: cs.whiteSpace,
              });
            }
          }
          return out;
        });
        expect(cut.length).toBeGreaterThan(0);
        for (const c of cut) {
          expect(c.ellipsis).toBe('ellipsis');
          expect(c.nowrap).toBe('nowrap');
          expect(c.title.length).toBeGreaterThan(0);
        }
        expect(diagnostics(page, [TOKEN]).leaked).toEqual([]);
      });
    }
  }

  test('crossing the breakpoint re-reads the row height and the window stays gap-free', async ({
    page,
  }) => {
    await open(page, { width: 1280 }, logRows(2000));
    await scrollY(page, 56 * 700);
    expect(await rowH(page)).toBe(56);
    await page.setViewportSize({ width: 900, height: 860 });
    await ready(page);
    expect(await rowH(page)).toBe(80);
    const n = await page.evaluate(() => {
      const list = document.querySelector('.logs-list') as HTMLElement;
      return Math.round(list.getBoundingClientRect().height);
    });
    expect(n).toBe(2000 * 80 + 2);
    await scrollY(page, 80 * 1300);
    expect(await gaps(page)).toEqual([]);
    // every row sits exactly where its index says, whatever the window did
    const at = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.log-item')].map((li) => [
        Number(li.dataset['index']),
        li.getBoundingClientRect().top,
      ]),
    );
    expect(at.length).toBeGreaterThan(5);
    for (let i = 1; i < at.length; i++) {
      const [ia, ta] = at[i - 1] as [number, number];
      const [ib, tb] = at[i] as [number, number];
      expect(tb - ta).toBeCloseTo((ib - ia) * 80, 0);
    }
    expect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
  });

  for (const [theme, lang] of [
    ['light', 'en'],
    ['dark', 'ja'],
  ] as const) {
    test(`no axe violations with the window in the middle of the list (${theme}/${lang})`, async ({
      page,
    }) => {
      await open(page, { theme, lang }, logRows(2000));
      await scrollY(page, 56 * 900);
      const r = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(
        r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
      ).toEqual([]);
      expect(await violations(page)).toEqual([]);
    });
  }
});

// --- real relay: 1,200 requests through fake providers ---------------------------------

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
  '1,200 real requests: a small DOM, and the keyboard alone reaches the oldest one',
  async ({ connected: page, relay }) => {
    relayTest.setTimeout(150_000);
    const one = async (route: string) => {
      const r = await fetch(`${relay.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: route, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await r.text();
    };
    const TOTAL = 1200;
    let next = 0;
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        while (next < TOTAL) {
          const i = next++;
          await one(i % 5 === 4 ? 'broken' : 'main');
        }
      }),
    );
    // wait on the relay's own log (it keeps what the admin API can return: at most 1,000 per read)
    await relayExpect
      .poll(
        async () =>
          ((await admin(relay, 'GET', '/logs?limit=1000')).json.requests as unknown[]).length,
        {
          timeout: 30_000,
        },
      )
      .toBe(1000);

    await page.goto('/#/logs');
    await page.locator('.log-row').first().waitFor();
    for (let i = 0; i < 5; i++) {
      const more = page.getByRole('button', { name: 'Load older requests' });
      if (!(await more.isVisible())) break;
      await more.click();
      await relayExpect.poll(() => held(page)).toBeGreaterThan(100 + i * 200);
    }
    await relayExpect.poll(() => held(page), { timeout: 20_000 }).toBe(1000);
    await relayExpect(page.getByText(/at most 1,000 at a time/)).toBeVisible();
    relayExpect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP);

    await page.locator('.log-row[tabindex="0"]').focus();
    await page.keyboard.press('End');
    await relayExpect(page.locator('.log-row:focus').locator('xpath=..')).toHaveAttribute(
      'aria-posinset',
      '1000',
    );
    relayExpect(await rows(page).count()).toBeLessThanOrEqual(DOM_CAP + 1);
    relayExpect(await gaps(page)).toEqual([]);
    // Enter opens the oldest request's detail, Escape comes back to that very row
    await page.keyboard.press('Enter');
    await relayExpect(page.getByRole('heading', { name: 'Request details' })).toBeFocused();
    await page.keyboard.press('Escape');
    await relayExpect(page.locator('.log-row:focus').locator('xpath=..')).toHaveAttribute(
      'aria-posinset',
      '1000',
    );
    await ready(page);
    const ring = await page.evaluate(() =>
      parseFloat(getComputedStyle(document.activeElement as Element).outlineWidth),
    );
    relayExpect(ring).toBe(2);
  },
);
