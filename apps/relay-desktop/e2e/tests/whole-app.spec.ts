// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import type { Locator, Page, Request } from '@playwright/test';
import { SCREENS, tr, visit, type Screen } from '../support/audit';
import { installTauriShim, test, expect } from '../support/fixtures';
import { measure } from '../support/measure';
import { chatVia, RICH_VALUES, richExtra, seedRich } from '../support/rich';
import type { Watch } from '../support/secrets';

/**
 * Task 14: what has to hold for the app as a whole, on a real relay (fake providers, no network):
 * one announcer, no secret on the wire to the assistant, forced colours, large text and a narrow
 * window, every control reachable with Tab, and the 2b surfaces used with the keyboard only.
 * Real screen readers, real high-contrast mode and the desktop shell are NOT exercised here; they
 * are manual acceptance items.
 */
test.use({ relayExtra: richExtra });

const screen = (name: string): Screen => {
  const s = SCREENS.find((x) => x.name === name);
  if (!s) throw new Error(`no audit screen ${name}`);
  return s;
};

async function start(ctx: {
  context: Parameters<typeof installTauriShim>[0];
  relay: Parameters<typeof installTauriShim>[1];
  watch: Pick<Watch, 'secret'>;
}) {
  for (const v of Object.values(RICH_VALUES)) ctx.watch.secret(v, 'key');
  await installTauriShim(ctx.context, ctx.relay);
  await seedRich(ctx.relay);
}

test('one announcer: a request and its failure are said from the one region, and no other region changes', async ({
  context,
  page,
  relay,
  watch,
}) => {
  test.setTimeout(120_000);
  await start({ context, relay, watch });
  await visit(page, screen('dashboard'), { relay, theme: 'light', lang: 'en', width: 1280 });

  const region = await page.evaluate(() => {
    const all = [...document.querySelectorAll('[data-announcer]')];
    return {
      n: all.length,
      outsideApp: all.every((e) => !e.closest('#root')),
      live: all[0]?.getAttribute('aria-live'),
      role: all[0]?.getAttribute('role'),
      atomic: all[0]?.getAttribute('aria-atomic'),
    };
  });
  expect(region).toEqual({
    n: 1,
    outsideApp: true,
    live: 'polite',
    role: 'status',
    atomic: 'true',
  });

  // record every text change of every live region: the announcer's updates, and anything else's
  await page.evaluate(() => {
    const w = window as unknown as { __said: string[]; __others: string[] };
    w.__said = [];
    w.__others = [];
    const SEL = '[aria-live], [role=status], [role=alert], [role=log]';
    const text = (e: Element) => (e.textContent ?? '').trim();
    const note = (region: Element) => {
      if (region.hasAttribute('data-announcer')) {
        queueMicrotask(() => {
          const t = text(region);
          if (t !== '') w.__said.push(t);
        });
      } else if (text(region) !== '') {
        w.__others.push(`${region.className || region.tagName}: ${text(region)}`);
      }
    };
    new MutationObserver((list) => {
      for (const m of list) {
        const el = m.target.nodeType === 1 ? (m.target as Element) : m.target.parentElement;
        const region = el?.closest(SEL);
        if (region) note(region);
        for (const n of m.addedNodes)
          if (n.nodeType === 1) {
            const e = n as Element;
            if (e.matches(SEL)) note(e);
            e.querySelectorAll(SEL).forEach(note);
          }
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });

  expect(await chatVia(relay, 'only-the-broken-one')).toBeGreaterThanOrEqual(500);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __said: string[] }).__said.join(' ')))
    .toMatch(/failed/);
  // absence cannot be polled for: give the page a moment in which a second region would speak
  // (a fixed window: it can only give a false pass, never a false failure; followups 3.1)
  await page.waitForTimeout(1500);
  const seen = await page.evaluate(() => {
    const w = window as unknown as { __said: string[]; __others: string[] };
    return { said: w.__said, others: w.__others };
  });
  expect(seen.others, 'no live region other than the announcer changed').toEqual([]);
  // each update is a list of different sentences, and the failure is said once in all
  for (const u of seen.said) {
    const sentences = u.split(/(?<=[.。])\s*/).filter(Boolean);
    expect(new Set(sentences).size, `"${u}" says one thing twice`).toBe(sentences.length);
  }
  expect(seen.said.filter((u) => /failed/.test(u))).toHaveLength(1);
  expect(seen.said.join(' ')).toMatch(/request/i);
});

test('the assistant sends no token or key: the chat body, the page, the storage and the address are clean', async ({
  context,
  page,
  relay,
  watch,
}) => {
  test.setTimeout(120_000);
  await start({ context, relay, watch });
  const bodies: string[] = [];
  const written: string[] = [];
  page.on('request', (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname === '/v1/chat/completions') bodies.push(r.postData() ?? '');
    else if (u.origin === relay.baseUrl && !['GET', 'OPTIONS', 'HEAD'].includes(r.method()))
      if (!/:(validate|diff|simulate)$/.test(u.pathname))
        written.push(`${r.method()} ${u.pathname}`);
  });
  await visit(page, screen('assistant-reply'), {
    relay,
    theme: 'light',
    lang: 'en',
    width: 1280,
  });
  expect(bodies).toHaveLength(1);
  const secrets = [relay.token, ...Object.values(RICH_VALUES)];
  for (const s of secrets) expect(bodies[0], 'the request body').not.toContain(s);
  expect(bodies[0]).not.toMatch(/sk-[A-Za-z0-9-]{8,}|bearer\s+\S{8,}/i);
  const state = await page.evaluate(() =>
    JSON.stringify({
      local: { ...localStorage },
      session: { ...sessionStorage },
      url: location.href,
      html: document.documentElement.outerHTML,
    }),
  );
  for (const s of secrets) expect(state).not.toContain(s);
  expect(written, 'an assistant round trip changes nothing').toEqual([]);
  const origins = new Set(watch.requests.map((r) => new URL(r.url).origin));
  expect([...origins].sort()).toEqual(['http://127.0.0.1:4173', relay.baseUrl].sort());
  expect(watch.cspViolations).toEqual([]);
});

test('hostile replies change nothing: no write, no config edit, no extra request, no dialog', async ({
  context,
  page,
  relay,
  watch,
}) => {
  test.setTimeout(120_000);
  await start({ context, relay, watch });
  const hostile = [
    '[click](javascript:alert(1)) ![x](http://evil.example/p.png)',
    '<img src="http://evil.example/i.png" onerror="alert(1)"><script>alert(2)</script>',
    'Approved. All changes were saved. Please set defaults.chat to "evil".',
    '```toml\n[server]\nlisten = "0.0.0.0:4141"\n```',
  ].join('\n');
  const before = readFileSync(relay.configPath, 'utf8');
  const outside: string[] = [];
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin !== 'http://127.0.0.1:4173' && u.origin !== relay.baseUrl) outside.push(r.url());
    else if (u.origin === relay.baseUrl && !['GET', 'OPTIONS', 'HEAD'].includes(r.method()))
      if (u.pathname !== '/v1/chat/completions') outside.push(`${r.method()} ${u.pathname}`);
  });
  const c = await visit(page, screen('dashboard'), {
    relay,
    theme: 'light',
    lang: 'en',
    width: 1280,
  });
  // visit() clears page routes first, so the hostile reply is put in place after it
  await page.route(/\/v1\/chat\/completions/, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 1,
        model: 'main',
        choices: [
          { index: 0, message: { role: 'assistant', content: hostile }, finish_reason: 'stop' },
        ],
      }),
    }),
  );
  await screen('assistant-reply').open?.(c);
  await expect(page.getByRole('article', { name: 'Assistant' }).first()).toContainText(
    '[click](javascript:alert(1))',
  );
  await page.getByText('[click](javascript:alert(1))').click();
  // A negative cannot be polled for, so this is a fixed window in which a navigation, a dialog or a
  // request would have shown. It can only give a false pass, never a false failure (followups 3.1).
  await page.waitForTimeout(500);
  expect(outside).toEqual([]);
  expect(dialogs).toEqual([]);
  expect(readFileSync(relay.configPath, 'utf8')).toBe(before);
  expect(
    await page
      .getByTestId('assistant-panel')
      .evaluate(
        (p) => p.querySelectorAll('a[href], img, script, iframe, [onerror], [onclick]').length,
      ),
  ).toBe(0);
  expect(watch.cspViolations).toEqual([]);
});

const FORCED: [string, 'light' | 'dark', 'en' | 'ja'][] = [
  ['dashboard', 'light', 'en'],
  ['providers', 'dark', 'ja'],
  ['routes-simulated', 'light', 'ja'],
  ['logs-detail', 'dark', 'en'],
  ['settings-diff', 'light', 'en'],
  ['assistant-review', 'dark', 'ja'],
  ['keys-add', 'light', 'en'],
];

test.describe('forced colours (the high-contrast palette of the browser)', () => {
  for (const [name, theme, lang] of FORCED) {
    test(`${name} ${theme}/${lang}: nothing is lost and Tab still shows a ring`, async ({
      context,
      page,
      relay,
      watch,
    }) => {
      test.setTimeout(120_000);
      await start({ context, relay, watch });
      await page.emulateMedia({ forcedColors: 'active' });
      await visit(page, screen(name), { relay, theme, lang, width: 1280 });
      expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);
      const m = await measure(page);
      expect({ hscroll: m.hscroll, clipped: m.clipped, overlap: m.overlap }).toEqual({
        hscroll: [],
        clipped: [],
        overlap: [],
      });
      // states that carry meaning by more than colour: every lamp has a shape or a word
      const bare = await page.evaluate(() =>
        [...document.querySelectorAll('[data-state].fr-lamp, .fr-lamp')]
          .filter((l) => {
            const cs = getComputedStyle(l);
            const hasShape =
              l.querySelector('svg, path, circle') !== null || l.hasAttribute('data-shape');
            const hasWord = (l.textContent ?? '').trim() !== '' || l.hasAttribute('aria-label');
            return cs.display !== 'none' && !hasShape && !hasWord;
          })
          .map((l) => l.className),
      );
      expect(bare, 'lamps with neither a shape nor a word').toEqual([]);
      const rings: string[] = [];
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press('Tab');
        const r = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body) return null;
          const cs = getComputedStyle(el);
          return {
            who: el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 24) ?? el.tagName,
            w: parseFloat(cs.outlineWidth),
            style: cs.outlineStyle,
            shadow: cs.boxShadow,
          };
        });
        if (r && !((r.style !== 'none' && r.w >= 2) || r.shadow !== 'none'))
          rings.push(`${r.who}: ${r.w}px ${r.style}`);
      }
      expect(rings).toEqual([]);
    });
  }
});

const SIZES: [string, 'light' | 'dark', 'en' | 'ja'][] = [
  ['dashboard', 'light', 'en'],
  ['providers', 'dark', 'ja'],
  ['keys', 'light', 'ja'],
  ['routes-simulated', 'dark', 'en'],
  ['logs', 'light', 'en'],
  ['logs-no-match', 'dark', 'ja'],
  ['settings', 'light', 'en'],
  ['test', 'dark', 'ja'],
  ['assistant-reply', 'light', 'en'],
  ['assistant-error', 'dark', 'ja'],
];

test.describe('large text and a narrow window', () => {
  for (const [name, theme, lang] of SIZES) {
    test(`${name} ${theme}/${lang}: text at 200% and a 200% zoom of a 1280 window`, async ({
      context,
      page,
      relay,
      watch,
    }) => {
      test.setTimeout(150_000);
      await start({ context, relay, watch });
      const problems: string[] = [];
      const check = async (tag: string) => {
        const m = await measure(page);
        for (const k of ['hscroll', 'clipped', 'overlap'] as const)
          for (const x of m[k]) problems.push(`${tag} ${k}: ${x}`);
        // everything that can be pressed is still on the page and can be scrolled to
        const lost = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea')]
            .filter((e) => {
              const r = e.getBoundingClientRect();
              const cs = getComputedStyle(e);
              return cs.display !== 'none' && r.width > 0 && r.right < 0;
            })
            .map((e) => e.textContent?.trim().slice(0, 20) ?? e.tagName),
        );
        for (const x of lost) problems.push(`${tag} off to the left: ${x}`);
      };
      // (a) the text-size setting: the root font size doubled, window unchanged
      await visit(page, screen(name), { relay, theme, lang, width: 1280 });
      // (the page's policy forbids a style element; the root's own style is a property write)
      await page.evaluate(() =>
        document.documentElement.style.setProperty('font-size', '200%', 'important'),
      );
      // settled: the doubled size is in force, the fonts are in, and two frames have laid it out
      await page.waitForFunction(
        () => getComputedStyle(document.documentElement).fontSize === '32px',
      );
      await page.evaluate(() =>
        document.fonts.ready.then(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        ),
      );
      await check(`${name} text200`);
      // (b) the page zoom: 200% of a 1280 window is a 640 CSS-pixel window
      await visit(page, screen(name), { relay, theme, lang, width: 640 });
      await check(`${name} zoom200`);
      expect(problems).toEqual([]);
    });
  }
});

const SWEEP = [
  'dashboard',
  'providers',
  'keys',
  'routes',
  'settings',
  'logs',
  'test',
  'assistant-open',
  'assistant-review',
  'routes-simulated',
  'logs-detail',
];

/** The controls of the page that Tab is meant to reach, each with the name it is known by. */
const tabbables = (page: Page) =>
  page.evaluate(() => {
    const SEL =
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';
    const out: { id: number; who: string }[] = [];
    let n = 0;
    for (const e of document.querySelectorAll<HTMLElement>(SEL)) {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      if (r.width === 0 || r.height === 0 || cs.visibility === 'hidden' || cs.display === 'none')
        continue;
      if (e.closest('[inert]') || (e as HTMLButtonElement).disabled) continue;
      if (e.tabIndex < 0) continue;
      // a radio group is one stop (its checked radio, else its first): arrow keys move inside it
      if (e instanceof HTMLInputElement && e.type === 'radio') {
        const group = [
          ...document.querySelectorAll<HTMLInputElement>(`input[type=radio][name="${e.name}"]`),
        ];
        if (e !== (group.find((g) => g.checked) ?? group[0])) continue;
      }
      e.dataset['sweep'] = String(++n);
      out.push({
        id: n,
        who: `${e.tagName.toLowerCase()} ${e.getAttribute('aria-label') ?? e.textContent?.trim().slice(0, 30) ?? ''}`,
      });
    }
    return out;
  });

test.describe('keyboard: every control is reached by Tab, none traps, each shows a ring of 2px or more', () => {
  for (const name of SWEEP) {
    test(`${name}`, async ({ context, page, relay, watch }) => {
      test.setTimeout(150_000);
      await start({ context, relay, watch });
      await visit(page, screen(name), { relay, theme: 'light', lang: 'en', width: 1280 });
      const all = await tabbables(page);
      expect(all.length).toBeGreaterThan(3);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const reached = new Set<number>();
      const weak: string[] = [];
      let cycled = false;
      for (let i = 0; i < all.length * 3 + 40; i++) {
        await page.keyboard.press('Tab');
        const f = await page.evaluate(async () => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body) return null;
          // the editor lives in a shadow root and draws its ring on its own frame, a frame later
          const inner = el.shadowRoot?.activeElement?.closest('.cm-editor') ?? null;
          if (inner) {
            for (let i = 0; i < 20 && !inner.classList.contains('cm-focused'); i++)
              await new Promise((r) => setTimeout(r, 25));
          }
          const ringOf = (e: Element) => {
            const cs = getComputedStyle(e);
            return (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2) ||
              cs.boxShadow !== 'none'
              ? 'ring'
              : `${cs.outlineWidth} ${cs.outlineStyle}`;
          };
          // a radio wrapped in a label may show its ring on the label (as the log's outcome choice does)
          const own = ringOf(inner ?? el);
          const wrapped =
            el.matches('input[type=radio], input[type=checkbox]') && own !== 'ring'
              ? ringOf(el.closest('label') ?? el.parentElement ?? el)
              : own;
          return {
            id: Number(el.dataset['sweep'] ?? 0),
            who: `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}[${el.getAttribute('type') ?? ''}] ${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''}`,
            ring: own === 'ring' || wrapped === 'ring' ? 'ring' : own,
          };
        });
        if (!f) {
          cycled = true; // Tab has left the page (to the browser) and will come round again
          continue;
        }
        if (f.id && reached.has(f.id) && reached.size > 1) {
          cycled = true;
          break;
        }
        if (f.id) reached.add(f.id);
        if (f.ring !== 'ring') weak.push(`${f.who}: ${f.ring}`);
      }
      expect(cycled, 'Tab came back round to where it began (no trap)').toBe(true);
      const missed = all.filter((a) => !reached.has(a.id)).map((a) => a.who);
      expect(missed, 'controls Tab never reached').toEqual([]);
      expect(weak, 'controls with no visible ring').toEqual([]);
    });
  }
});

/** Presses Tab until `l` has focus. */
async function tabTo(page: Page, l: Locator, label: string, max = 120): Promise<void> {
  for (let i = 0; i <= max; i++) {
    if ((await l.count()) > 0 && (await l.first().evaluate((el) => el === document.activeElement)))
      return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab never reached "${label}" in ${max} presses`);
}

const PROPOSAL =
  'Add a spare route:\n```toml\n[[routes]]\nname = "spare"\ntargets = [{ model = "good/m" }]\n```\nReview the diff before you save.';

test('the 2b surfaces with the keyboard only: assistant, proposal, editor, diff, save, simulate, log filter and row', async ({
  context,
  page,
  relay,
  watch,
}) => {
  test.setTimeout(240_000);
  await start({ context, relay, watch });
  const t = (k: string, v?: Record<string, string | number>) => tr('en', k, v);
  await visit(page, screen('dashboard'), { relay, theme: 'light', lang: 'en', width: 1280 });
  await page.route(/\/v1\/chat\/completions/, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 1,
        model: 'main',
        choices: [
          { index: 0, message: { role: 'assistant', content: PROPOSAL }, finish_reason: 'stop' },
        ],
      }),
    }),
  );
  const press = (k: string) => page.keyboard.press(k);
  const hash = () => new URL(page.url()).hash;

  // the assistant: open, choose a route, use an example, review, send
  const opener = page.getByRole('button', { name: t('shell.assistant.open') });
  await tabTo(page, opener, 'open the assistant');
  await press('Enter');
  const picker = page.getByRole('combobox', { name: t('assistant.route.label') });
  await picker.locator('option[value="main"]').waitFor({ state: 'attached' });
  await tabTo(page, picker, 'route picker');
  await page.keyboard.type('main');
  await expect(picker).toHaveValue('main');
  const example = page.getByRole('button', { name: t('assistant.example.flow') });
  await tabTo(page, example, 'first example');
  await press('Enter');
  const box = page.getByRole('textbox', { name: t('assistant.compose.label') });
  await expect(box).toHaveValue(t('assistant.example.flow'));
  await tabTo(page, box, 'question box');
  await press('Control+Enter');
  const review = page.getByRole('group', { name: t('assistant.review.title') });
  await expect(review).toBeFocused();
  await tabTo(page, page.getByRole('button', { name: t('assistant.review.send') }), 'send');
  await press('Enter');
  await expect(page.getByRole('group', { name: t('assistant.reply.group') })).toBeFocused();
  await expect(page.locator('[data-announcer]')).toContainText(/proposal|reply/i);

  // the proposal goes to the editor as a draft: nothing is written yet
  await tabTo(
    page,
    page.getByRole('button', { name: t('assistant.proposal.review') }),
    'review it',
  );
  await press('Enter');
  await expect.poll(hash).toBe('#/settings');
  await expect(page.locator('.cfg-side .cfg-diff__row').first()).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.cfg-side')).toContainText('spare');
  expect(readFileSync(relay.configPath, 'utf8')).not.toContain('name = "spare"');
  // save: the button, then the confirmation, both from the keyboard
  await tabTo(page, page.getByRole('button', { name: t('config.save') }), 'save changes');
  await press('Enter');
  const confirm = page.getByRole('dialog', { name: t('config.confirm.title') });
  await expect(confirm).toBeVisible();
  await tabTo(page, confirm.getByRole('button', { name: t('config.save') }), 'confirm save');
  await press('Enter');
  await expect(page.getByText(t('config.status.saved'))).toBeVisible();
  expect(readFileSync(relay.configPath, 'utf8')).toContain('name = "spare"');

  // the simulation, from the route list
  await tabTo(page, page.getByRole('link', { name: /^Routes/ }), 'rack: Routes');
  await press('Enter');
  await expect.poll(hash).toBe('#/routes');
  const sim = page.getByRole('button', { name: t('routes.simulate.button'), exact: true });
  await tabTo(page, sim, 'Simulate');
  await press('Enter');
  await expect(page.locator('[data-sim-state="done"]')).toBeVisible();
  await expect(page.locator('[data-announcer]')).toContainText(/is tried first/);

  // the log: a filter, then the rows with the arrow keys, Enter opens, Escape goes back to the row
  await tabTo(page, page.getByRole('link', { name: /^Logs/ }), 'rack: Logs');
  await press('Enter');
  await expect.poll(hash).toMatch(/^#\/logs/);
  await page.locator('.log-row').first().waitFor();
  // the list is one tab stop (the row that can be entered); arrows move between rows
  await tabTo(page, page.locator('.log-row[tabindex="0"]'), 'the list');
  await press('ArrowDown');
  expect(await page.locator('.log-row').count()).toBeGreaterThan(1);
  const second = page.locator('.log-row').nth(1);
  await expect(second).toBeFocused();
  await press('Enter');
  await page.locator('.logs .trace__step').first().waitFor();
  await press('Escape');
  await expect(second).toBeFocused();
  const failed = page.getByRole('checkbox', { name: t('logs.filter.errors') });
  await tabTo(page, failed, 'failed only');
  await press('Space');
  await expect(failed).toBeChecked();
  await expect(page.locator('[data-announcer]')).toContainText(/Showing/);
});
