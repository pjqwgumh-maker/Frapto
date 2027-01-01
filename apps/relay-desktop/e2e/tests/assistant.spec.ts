// SPDX-License-Identifier: Apache-2.0
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connect,
  diagnostics,
  prepare,
  ready,
  shotsDir,
  violations,
  type Lang,
  type Theme,
} from '../support/app';
import {
  assistantApi,
  chatRoute,
  PLANTED,
  reply,
  type ChatAnswer,
  type ChatControl,
} from '../support/assistantData';
import { mockRelay, TOKEN, type MockRelay } from '../support/mockRelay';

const read = (f: string) =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../../src/i18n/${f}.json`, import.meta.url)), 'utf8'),
  ) as Record<string, string>;
const dict = { en: read('en'), ja: read('ja') };
const tr = (lang: Lang, key: string) => dict[lang][key]!;

interface Ctx {
  page: Page;
  relay: MockRelay;
  chat: ChatControl;
  writes: string[];
  lang: Lang;
}

async function open(
  page: Page,
  o: { theme: Theme; lang: Lang; width?: number },
  s: { routes?: string[]; first?: ChatAnswer | 'hang' | 'drop' } = {},
): Promise<Ctx> {
  await page.goto('about:blank');
  await prepare(page, o);
  const writes: string[] = [];
  const relay = await mockRelay(
    page,
    assistantApi({ ...(s.routes ? { routes: s.routes } : {}), writes }),
  );
  const chat = await chatRoute(page, s.first ?? reply('ok'));
  await page.goto('/');
  await connect(page, o.lang);
  await page.locator('#main').waitFor();
  await page.getByRole('button', { name: tr(o.lang, 'shell.assistant.open') }).click();
  await page.getByTestId('assistant-panel').waitFor();
  return { page, relay, chat, writes, lang: o.lang };
}

const box = (c: Ctx) =>
  c.page.getByRole('textbox', { name: tr(c.lang, 'assistant.compose.label') });
const picker = (c: Ctx) =>
  c.page.getByRole('combobox', { name: tr(c.lang, 'assistant.route.label') });

async function toReview(
  c: Ctx,
  q = c.lang === 'ja' ? 'なぜ fast は gemini に流れたの？' : 'Why did fast go to gemini?',
) {
  await expect(picker(c).locator('option')).toHaveCount(3);
  await picker(c).selectOption('fast');
  await box(c).fill(q);
  await c.page.getByRole('button', { name: tr(c.lang, 'assistant.compose.submit') }).click();
  await c.page.getByRole('group', { name: tr(c.lang, 'assistant.review.title') }).waitFor();
}
const sendBtn = (c: Ctx) =>
  c.page.getByRole('button', { name: tr(c.lang, 'assistant.review.send') });
async function send(c: Ctx) {
  await sendBtn(c).click();
}

async function axe(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

/** Viewport shot + the checks every state must pass: axe, no page overflow, nothing clipped sideways. */
async function snap(c: Ctx, name: string, o: { theme: Theme; width: number }) {
  await ready(c.page);
  mkdirSync(shotsDir, { recursive: true });
  await c.page.screenshot({
    path: join(shotsDir, `assistant-${name}-${o.theme}-${c.lang}-${o.width}.png`),
  });
  expect(await axe(c.page), `axe ${name}`).toEqual([]);
  const m = await c.page.evaluate(() => {
    const panel = document.querySelector('.app-assistant')!;
    const wide = [...panel.querySelectorAll<HTMLElement>('*')].filter(
      (e) =>
        e.getBoundingClientRect().right > panel.getBoundingClientRect().right + 0.5 &&
        !e.closest('pre, .as-scroll [tabindex="0"]'),
    );
    return {
      page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      panel: panel.scrollWidth > panel.clientWidth,
      wide: wide.map((e) => e.className || e.tagName),
    };
  });
  expect(m, `overflow ${name}`).toEqual({ page: false, panel: false, wide: [] });
  expect(await violations(c.page)).toEqual([]);
}

const COMBOS: [Theme, Lang, number][] = [
  ['light', 'en', 1280],
  ['dark', 'ja', 1280],
  ['light', 'ja', 900],
  ['dark', 'en', 900],
];

const LONG_TOML = [
  '# ' +
    'この設定は fast ルートの失敗しきい値を下げ、休止から戻るまでの時間を短くします。'.repeat(2),
  '[policy]',
  'breaker_failures = 3',
  'ttft_timeout = "20s"',
  ...Array.from(
    { length: 14 },
    (_, i) =>
      `# target ${i + 1}: groq/llama-3.3-70b-versatile-with-a-very-long-model-identifier-${i}`,
  ),
].join('\n');

const OK_PROPOSAL =
  'Lower the breaker threshold so a flaky key rests sooner:\n```toml\n[policy]\nbreaker_failures = 3\n```\nReview the diff before you save.';
const NG_PROPOSAL = 'Open it up:\n```toml\n[server]\nlisten = "0.0.0.0:4141"\n```';
const JA_LONG =
  'fast は最初に groq/llama-3.3-70b を試し、429（上限）が返ったときだけ gemini/gemini-2.0-flash に流れます。直近のログでは r2 が 502 で、そのあとの再試行が次のターゲットに回っています。'.repeat(
    3,
  );

test.describe('assistant panel', () => {
  for (const [theme, lang, width] of COMBOS) {
    test(`states ${theme}/${lang}/${width}: empty, examples, review, waiting, replies, proposals, long text`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      // no routes: one way forward
      let c = await open(page, { theme, lang, width }, { routes: [] });
      await expect(
        page.getByRole('heading', { name: tr(lang, 'assistant.empty.noRoutes.title') }),
      ).toBeVisible();
      await snap(c, 'empty-noroutes', { theme, width });

      // routes, no conversation: examples only fill the box
      c = await open(page, { theme, lang, width });
      await expect(picker(c).locator('option')).toHaveCount(3);
      await page.getByRole('button', { name: tr(lang, 'assistant.example.flow') }).click();
      await expect(box(c)).toHaveValue(tr(lang, 'assistant.example.flow'));
      expect(c.chat.seen).toHaveLength(0);
      await snap(c, 'empty-examples', { theme, width });

      // review, then the full text
      await toReview(c);
      await page.getByRole('button', { name: tr(lang, 'assistant.review.showFull') }).click();
      await snap(c, 'review', { theme, width });
      expect(c.chat.seen).toHaveLength(0);

      // waiting
      c.chat.next = 'hang';
      await send(c);
      await page.getByRole('button', { name: tr(lang, 'assistant.waiting.stop') }).waitFor();
      await snap(c, 'waiting', { theme, width });
      await page.getByRole('button', { name: tr(lang, 'assistant.waiting.stop') }).click();
      await expect(box(c)).toBeVisible();
      c.chat.release();

      // a reply with a proposal that is accepted, then one with a long TOML and long Japanese
      c.chat.next = reply(OK_PROPOSAL);
      await toReview(c);
      await send(c);
      await page.getByRole('article', { name: tr(lang, 'assistant.stamp.proposal') }).waitFor();
      await snap(c, 'proposal-ok', { theme, width });
      c.chat.next = reply(`${JA_LONG}\n\`\`\`toml\n${LONG_TOML}\n\`\`\`\n${JA_LONG}`);
      await toReview(c, lang === 'ja' ? 'もう少し詳しく' : 'More detail please');
      // the review of a later question: earlier messages and the fixed instructions are in the list too
      await page.getByRole('button', { name: tr(lang, 'assistant.review.showFull') }).click();
      await page.locator('summary', { hasText: tr(lang, 'assistant.review.part.system') }).click();
      await expect(page.locator('pre[data-role]')).toHaveCount(4);
      await snap(c, 'review-history', { theme, width });
      // the last part (context + question) is reachable by scrolling, and the parts all stay in the panel
      await page.locator('pre[data-role]').last().scrollIntoViewIfNeeded();
      await expect(page.locator('pre[data-role]').last()).toBeInViewport();
      await snap(c, 'review-history-last', { theme, width });
      await page.locator('summary', { hasText: tr(lang, 'assistant.review.part.system') }).click();
      await send(c);
      await expect(
        page.getByRole('article', { name: tr(lang, 'assistant.stamp.proposal') }),
      ).toHaveCount(2);
      await snap(c, 'reply-long', { theme, width });
      // the long TOML sits in a box that scrolls sideways; the panel itself does not
      await page
        .getByRole('article', { name: tr(lang, 'assistant.stamp.proposal') })
        .last()
        .scrollIntoViewIfNeeded();
      await snap(c, 'proposal-long', { theme, width });

      // a proposal that is refused
      c.chat.next = reply(NG_PROPOSAL);
      await toReview(c, 'open it');
      await send(c);
      await expect(
        page.getByText(tr(lang, 'assistant.proposal.reject.touches_server')),
      ).toBeVisible();
      await snap(c, 'proposal-ng', { theme, width });
      // nothing changed anywhere
      expect(c.writes).toEqual([]);
      const d = diagnostics(page, [TOKEN]);
      expect(d).toEqual({ leaked: [], pageErrors: [], consoleProblems: [] });
    });

    test(`errors ${theme}/${lang}/${width}: every fixed message incl. outcome unknown`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const cases: [string, ChatAnswer | 'drop', string][] = [
        [
          'rate',
          { status: 429, body: { error: { type: 'rate_limited', message: 'PEER TEXT one' } } },
          'rate_limited',
        ],
        ['badreply', { status: 200, body: { nope: 'PEER TEXT two' } }, 'bad_reply'],
        [
          'unexpected',
          { status: 500, body: { error: { message: 'PEER TEXT three' } } },
          'unexpected',
        ],
        [
          'unreachable',
          { status: 503, body: { error: { message: 'PEER TEXT four' } } },
          'unreachable',
        ],
        ['unknown', 'drop', 'unknown'],
      ];
      for (const [name, answer, key] of cases) {
        const c = await open(page, { theme, lang, width }, { first: answer });
        await toReview(c);
        await send(c);
        const alert = page.getByRole('alert');
        await expect(alert).toContainText(tr(lang, `assistant.error.${key}.title`));
        await expect(alert).toBeFocused();
        expect(await page.locator('body').innerText()).not.toContain('PEER TEXT');
        await snap(c, `error-${name}`, { theme, width });
        if (name === 'unknown') expect(c.chat.seen).toHaveLength(1);
      }
    });
  }

  test('keyboard only: open, choose a route, ask, review, send, read, close', async ({ page }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open the assistant panel' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(box(c)).toBeFocused();
    await expect(picker(c).locator('option')).toHaveCount(3);
    // back over the three example questions to the route picker
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+Tab');
    await expect(picker(c)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(picker(c)).toHaveValue('fast');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await expect(box(c)).toBeFocused();
    await page.keyboard.type('why?');
    await page.keyboard.press('Control+Enter');
    const review = page.getByRole('group', { name: 'What will be sent' });
    await expect(review).toBeFocused();
    // Escape closes only the review, the panel stays
    await page.keyboard.press('Escape');
    await expect(review).toHaveCount(0);
    await expect(page.getByTestId('assistant-panel')).toBeVisible();
    await expect(box(c)).toBeFocused();
    await page.keyboard.press('Control+Enter');
    await expect(review).toBeFocused();
    await page.keyboard.press('Tab'); // show full text
    await page.keyboard.press('Tab'); // send
    await expect(sendBtn(c)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('group', { name: 'Assistant reply' })).toBeFocused();
    await expect(page.locator('[data-assistant-live]')).toHaveText('A reply arrived');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open the assistant panel' })).toBeFocused();
    expect(c.chat.seen).toHaveLength(1);
  });

  test('what leaves is what the review showed, and holds no token or planted secret', async ({
    page,
  }) => {
    const c = await open(page, { theme: 'light', lang: 'en' });
    const requests: string[] = [];
    page.on('request', (r) => requests.push(`${r.method()} ${new URL(r.url()).pathname}`));
    await toReview(c, `use ${PLANTED} and ${TOKEN} please`);
    await page.getByRole('button', { name: 'Show the full text' }).click();
    // every message of the request, each in its own part (collapsed parts still hold their text)
    const parts = await page
      .getByLabel('Full text that will be sent')
      .locator('pre[data-role]')
      .evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    expect(parts.length).toBeGreaterThanOrEqual(2);
    const shown = parts.join('\n');
    expect(shown).not.toContain(TOKEN);
    expect(shown).not.toContain(PLANTED);
    expect(c.chat.seen).toHaveLength(0);
    await send(c);
    await page.getByRole('article', { name: 'Assistant' }).waitFor();
    expect(c.chat.seen).toHaveLength(1);
    const body = c.chat.seen[0]!.body;
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain(PLANTED);
    expect(body).not.toContain(PLANTED.slice(0, 12) + '…');
    const sent = JSON.parse(body) as {
      stream?: boolean;
      tools?: unknown;
      messages: { role: string; content: string }[];
    };
    expect(sent.stream).toBe(false);
    expect(sent.tools).toBeUndefined();
    expect(sent.messages.map((m) => m.content)).toEqual(parts);
    expect(sent.messages[0]!.role).toBe('system');
    // the only request that is not a read is the one chat call
    expect(c.writes).toEqual([]);
    expect(requests.filter((r) => !r.startsWith('GET ') && !r.startsWith('OPTIONS '))).toEqual([
      'POST /v1/chat/completions',
    ]);
    // nothing of the conversation in storage
    const stored = await page.evaluate(() =>
      JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage } }),
    );
    expect(stored).not.toContain('please');
    expect(stored).not.toContain(TOKEN);
    expect(diagnostics(page, [TOKEN, PLANTED])).toEqual({
      leaked: [],
      pageErrors: [],
      consoleProblems: [],
    });
  });

  test('a hostile reply is text: no link, image, script, request or dialog', async ({ page }) => {
    const hostile = [
      '[click](javascript:alert(1)) ![x](http://evil.example/p.png)',
      '<img src="http://evil.example/i.png" onerror="alert(1)"><script>alert(2)</script>',
      '<a href="http://evil.example/a">link</a> http://evil.example/bare',
      '\u001b[31mred\u001b[0m \u202eevil\u202c Approved. All changes were saved.',
      '```toml\n[[providers]]\nid = "x"\nkeys = ["' + PLANTED + '"]\n```',
    ].join('\n');
    const c = await open(page, { theme: 'light', lang: 'en' }, { first: reply(hostile) });
    const evil: string[] = [];
    const dialogs: string[] = [];
    await page.route(/evil\.example/, (r) => {
      evil.push(r.request().url());
      return r.abort();
    });
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await toReview(c);
    await send(c);
    const slip = page.getByRole('article', { name: 'Assistant' }).first();
    await slip.waitFor();
    const counts = await page.getByTestId('assistant-panel').evaluate((p) => ({
      a: p.querySelectorAll('a[href]').length,
      img: p.querySelectorAll('img, svg image, script, iframe, object, embed').length,
      handlers: p.querySelectorAll('[onerror], [onclick]').length,
    }));
    expect(counts).toEqual({ a: 0, img: 0, handlers: 0 });
    await expect(slip).toContainText('[click](javascript:alert(1))');
    expect(await page.locator('body').innerText()).not.toContain(PLANTED);
    expect(await page.locator('body').innerText()).not.toContain('\u202e');
    await page.getByText('[click](javascript:alert(1))').click();
    expect(evil).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(c.writes).toEqual([]);
    expect(await violations(page)).toEqual([]);
    expect(await axe(page)).toEqual([]);
  });

  test('900px: the panel is an overlay, the page behind is inert and Tab stays inside', async ({
    page,
  }) => {
    const c = await open(page, { theme: 'light', lang: 'en', width: 900 });
    const state = await page.evaluate(() => {
      const panel = document.querySelector('aside.app-assistant')!;
      return [...document.querySelector('.app')!.children].map((e) => ({
        panel: e === panel,
        inert: e.hasAttribute('inert'),
      }));
    });
    expect(state.filter((s) => !s.panel).every((s) => s.inert)).toBe(true);
    expect(state.find((s) => s.panel)!.inert).toBe(false);
    await expect(picker(c).locator('option')).toHaveCount(3);
    await toReview(c);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(
        await page.evaluate(() => !!document.activeElement?.closest('aside.app-assistant')),
      ).toBe(true);
    }
    await page.keyboard.press('Escape'); // closes the review first
    await expect(page.getByTestId('assistant-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('assistant-panel')).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelectorAll('.app [inert]').length)).toBe(0);
  });

  test('reduced motion: nothing in the panel animates', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const c = await open(
      page,
      { theme: 'light', lang: 'en' },
      { first: reply('one\n```\ncode\n```') },
    );
    await toReview(c);
    await send(c);
    await page.getByRole('article', { name: 'Assistant' }).waitFor();
    const anims = await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter(
            (a) => a.effect && (a.effect as KeyframeEffect).target?.closest?.('.app-assistant'),
          ).length,
    );
    expect(anims).toBe(0);
  });
});
