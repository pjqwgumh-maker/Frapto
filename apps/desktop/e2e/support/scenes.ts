// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { Entry, EntryStatus, Stamp } from '../../src/store/types';
import { composer, expect, manualConnect, test } from './fixtures';
import { withRelay, type Rig } from './relay';
import { CANARY_TOKEN, type Watch } from './secrets';
import type { Shell } from './shell';
import { setLang, setTheme, type Lang, type Theme } from './shoot';

/**
 * The screens and states of Frapto Desktop, each reachable by name, for the tests that judge the whole
 * application rather than one scenario (a11y, matrix, design probe, keyboard, Japanese wrapping).
 *
 * A scene has the page stand where a person would see it and returns when it is quiet. Every scene runs
 * against a real `frapto-relay`; the chat scenes hold their conversations in the stand-in shell's store, seeded
 * with rows of every outcome, so one screen can show a complete, a cut, a stopped, an unknown and a failed
 * answer side by side. The page's clock is fixed (`NOW`), so what the ledger says about the day ("Today",
 * "Yesterday") and the time of a row is the same on every run.
 */

/** 2026-12-30 12:00 UTC. The page's clock stands here (page.clock.setFixedTime) and the seeds count back from it. */
export const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const LANGS: Lang[] = ['en', 'ja'];
export const THEMES: Theme[] = ['light', 'dark'];
/** The three widths the design is judged at (900 folds the index). */
export const WIDTHS = [900, 1280, 1600] as const;

export interface Ctx {
  page: Page;
  rig: Rig;
  watch: Watch;
  /** Only in a shell scene. */
  shell: Shell | undefined;
  /** Run (last first) when the scene is left: a second relay, a held stream. */
  cleanups: (() => Promise<void> | void)[];
}

export interface Scene {
  name: string;
  /** `web`: the typed-in form of web mode (no shell). `shell`: the Tauri stand-in answers the page. */
  mode: 'web' | 'shell';
  /** `gate`: a screen in front of the chat. `chat`: the chat. `dialog`: the chat with a dialog open. */
  kind: 'gate' | 'chat' | 'dialog';
  /** The state of the answers on screen (chat scenes), for the tests that look for it. */
  states?: string[];
  open(c: Ctx): Promise<void>;
  /**
   * For a `dialog` scene: opens the dialog again on the chat already on screen. A modal dialog makes the rest
   * of the page inert (the language and theme keys cannot be pressed), so a test that changes them closes the
   * dialog first (Escape) and opens it again with this.
   */
  reopen?(c: Ctx): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------
// Seeding

const uuid = () => randomUUID();

interface SeedRow {
  role: 'user' | 'answer';
  text: string;
  status?: EntryStatus;
  stamp?: Stamp;
}

/** A conversation and its entries, written straight into the store the stand-in shell answers from. */
export async function seed(
  shell: Shell,
  o: { title: string; route?: string; at: number; rows?: SeedRow[] },
): Promise<string> {
  const id = uuid();
  await shell.store.create({ id, title: o.title, route: o.route ?? 'frapto/auto' }, o.at);
  let t = o.at;
  for (const r of o.rows ?? []) {
    t += MINUTE;
    const e: Omit<Entry, 'seq'> = {
      id: uuid(),
      conversationId: id,
      role: r.role,
      text: r.text,
      status: r.status ?? 'complete',
      ...(r.stamp ? { stamp: r.stamp } : {}),
      createdAt: t,
    };
    await shell.store.append(e, t);
  }
  return id;
}

const you = (text: string): SeedRow => ({ role: 'user', text });
const reply = (text: string, status: EntryStatus, stamp?: Stamp): SeedRow => ({
  role: 'answer',
  text,
  status,
  ...(stamp ? { stamp } : {}),
});

export const OUTCOMES_TITLE = 'Release notes draft';

const RELEASE_ANSWER = [
  'The change has three parts.',
  '',
  '- The config loader reads the new `[server]` table.',
  '- A bad address now fails at start, not at the first call.',
  '- The health check no longer needs a token.',
  '',
  '```',
  'frapto-relay --config ./config.toml',
  '```',
].join('\n');

/** One conversation with every outcome an answer can have, oldest first. */
export const OUTCOME_ROWS: SeedRow[] = [
  you('Summarize the diff below in three lines, then show how to start the relay with it.'),
  reply(RELEASE_ANSWER, 'complete', {
    route: 'fast',
    target: 'openai/gpt-4o-mini',
    attempts: 1,
  }),
  you('Now the same again, but shorter.'),
  reply(
    'Three changes: a new [server] table, an early address check, a token-free health check.',
    'complete',
    {
      route: 'main',
      target: 'bk/m',
      attempts: 2,
      fallbackReason: 'rate_limited',
    },
  ),
  you('Write a regular expression that matches a version number such as 1.4.2.'),
  reply('The pattern you want is ^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.', 'partial', {
    route: 'fast',
    target: 'openai/gpt-4o-mini',
    attempts: 1,
  }),
  you('Explain what that pattern does.'),
  reply('It accepts a number without a leading zero, then a dot, then', 'stopped', {
    route: 'fast',
    target: 'openai/gpt-4o-mini',
    attempts: 1,
  }),
  you('And for a date such as 2026-12-30?'),
  reply('', 'unknown'),
  you('Try once more with the date.'),
  reply('', 'failed'),
  you('One more line that was sent and never answered.'),
  reply('', 'pending'),
];

/** Japanese prose long enough to wrap several times, in the user's and the model's voice. */
export const JA_ROWS: SeedRow[] = [
  you(
    'この変更の要点を、初めて読む人にも分かるように、三つの段落に分けて説明してください。専門用語にはひとこと補足を付けてください。',
  ),
  reply(
    [
      'この変更では、設定ファイルの読み込みが新しい「サーバー」の項目に対応しました。これまでは起動した後の最初の呼び出しで初めて誤りに気づいていましたが、これからは起動する時点で分かります。',
      '',
      '二つ目は、アドレスの検査です。接続先が正しい形でないときは、何がいけないのかを短い文で伝えて、そこで止まります。そのため、原因を探すために記録を読み込む必要がなくなります。',
      '',
      '三つ目は、動作確認の呼び出しです。これまでは合言葉（トークン）が必要でしたが、今は要りません。ただし、中身を返す呼び出しには、これまでどおり合言葉が必要です。',
    ].join('\n'),
    'complete',
    { route: 'fast', target: 'openai/gpt-4o-mini', attempts: 1 },
  ),
  you('ありがとうございます。では、二つ目の段落をもう少し短くまとめ直してもらえますか。'),
  reply('アドレスが正しい形でないときは、起動の時点で理由を伝えて止まります。', 'complete', {
    route: 'fast',
    target: 'openai/gpt-4o-mini',
    attempts: 2,
    fallbackReason: 'timeout',
  }),
];

/** Words that do not break: a path, a hash and an address, in a message and in an answer. */
const LONG_ROWS: SeedRow[] = [
  you(
    'Why does /home/someone/projects/frapto/apps/desktop/src/features/ledger/AnswerTextWithAVeryLongName.tsx fail with 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef?',
  ),
  reply(
    [
      'Because https://example.invalid/a/very/long/path/that/has/no/spaces/in/it/at/all/and/keeps/going/and/going/until/it/meets/the/edge is not a link here: it is text.',
      '',
      '```',
      'const reallyLongLine = "a line of code that is a good deal wider than the column it sits in, so it has to scroll inside its own box";',
      '```',
      '',
      '- a list item that is also very long and goes on for quite a while so that it wraps onto a second and then a third line of the column',
      '- short',
    ].join('\n'),
    'complete',
    { route: 'main', target: 'openai/gpt-4o-mini-long-target-name', attempts: 1 },
  ),
];

/** A title at the limit (120 characters), words that cannot break, Japanese, and the plain kind. */
const LONG_TITLES = [
  'A conversation whose name is as long as the store allows, which is one hundred and twenty characters, so it has to be cut',
  'AveryLongTitleThatHasNoSpacesInItAtAllAndKeepsGoingUntilItMeetsTheEdgeOfTheIndexColumnAndThenSome01234567',
  '二つの経路を比べて、どちらが速いかを調べるための、とても長い名前の会話（題名も長くて二行に収まらない場合）',
];
const PLAIN_TITLES = [
  'Release notes draft',
  'Regular expression for versions',
  'Monday stand-up',
  'Translate the README',
  'Explain this stack trace',
  'Shell one-liners',
  'Cover letter',
  'Budget sheet formulas',
  'Trip to Kyoto',
  '議事録の要約',
  'メールの下書き',
  'Git rebase help',
];

// ---------------------------------------------------------------------------------------------------------
// Helpers for the scenes

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** At 900px the index folds under its heading: opens it (nothing happens when it is already open). */
export async function openIndex(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: /^Conversations|^会話/, expanded: false });
  if ((await toggle.count()) > 0 && (await toggle.first().isVisible()))
    await toggle.first().click();
}

/** Opens a seeded conversation from the index. The index may be folded (900px): it is opened first. */
export async function openConversation(page: Page, title: string): Promise<void> {
  await openIndex(page);
  const row = page.getByRole('button', { name: new RegExp(`^${escapeRe(title.slice(0, 30))}`) });
  await row.first().click();
}

async function start(c: Ctx, width = 1280): Promise<void> {
  await c.page.clock.setFixedTime(NOW);
  await c.page.setViewportSize({ width, height: 900 });
  await c.page.goto('/');
}

async function shellChat(c: Ctx, title: string): Promise<void> {
  await start(c);
  await composer(c.page).waitFor();
  await openConversation(c.page, title);
  await expect(c.page.getByRole('heading', { level: 1 }).first()).toContainText(title.slice(0, 20));
}

async function extraRelay(c: Ctx, o: Parameters<typeof withRelay>[0]): Promise<Rig> {
  const other = await withRelay(o);
  c.cleanups.push(() => other.dispose());
  c.watch.secret(other.relay.token);
  c.watch.bearerOrigin(new URL(other.relay.baseUrl).origin);
  return other;
}

const heading = (c: Ctx, name: string) =>
  expect(c.page.getByRole('heading', { name, level: 1 })).toBeVisible();

export const SCENES: Scene[] = [
  // Gates, web mode --------------------------------------------------------------------------------------
  {
    name: 'gate-connect',
    mode: 'web',
    kind: 'gate',
    async open(c) {
      await start(c);
      await expect(c.page.getByLabel('Relay address')).toBeVisible();
    },
  },
  {
    name: 'gate-origin-refused',
    mode: 'web',
    kind: 'gate',
    async open(c) {
      const other = await extraRelay(c, { origins: [] });
      await start(c);
      await manualConnect(c.page, other.relay);
      await heading(c, 'Relay refused this window');
    },
  },
  {
    name: 'gate-token-refused',
    mode: 'web',
    kind: 'gate',
    async open(c) {
      await start(c);
      await manualConnect(c.page, { baseUrl: c.rig.relay.baseUrl, token: CANARY_TOKEN });
      await heading(c, 'Relay did not accept the connection');
    },
  },
  {
    name: 'gate-no-routes',
    mode: 'web',
    kind: 'gate',
    async open(c) {
      const other = await extraRelay(c, { routes: false });
      await start(c);
      await manualConnect(c.page, other.relay);
      await heading(c, 'Relay has no route yet');
    },
  },
  // Gates, shell mode ------------------------------------------------------------------------------------
  {
    name: 'gate-looking',
    mode: 'shell',
    kind: 'gate',
    async open(c) {
      let release!: () => void;
      c.shell!.hold = new Promise<void>((r) => (release = r));
      c.cleanups.push(release);
      await start(c);
      await heading(c, 'Looking for Relay');
    },
  },
  {
    name: 'gate-relay-missing',
    mode: 'shell',
    kind: 'gate',
    async open(c) {
      c.shell!.relayMissing = true;
      await start(c);
      await heading(c, 'Not connected to Relay');
    },
  },
  {
    name: 'gate-starting',
    mode: 'shell',
    kind: 'gate',
    async open(c) {
      c.shell!.relayMissing = true;
      await start(c);
      await heading(c, 'Not connected to Relay');
      let release!: () => void;
      c.shell!.hold = new Promise<void>((r) => (release = r));
      c.cleanups.push(release);
      await c.page.getByRole('button', { name: 'Start Relay' }).click();
      await heading(c, 'Starting Relay');
    },
  },
  {
    name: 'gate-store-unavailable',
    mode: 'shell',
    kind: 'gate',
    async open(c) {
      c.shell!.storeAvailable = false;
      await start(c);
      await heading(c, 'Conversations cannot be saved');
    },
  },
  // The chat ---------------------------------------------------------------------------------------------
  {
    name: 'chat-empty',
    mode: 'shell',
    kind: 'chat',
    async open(c) {
      await start(c);
      await composer(c.page).waitFor();
      await expect(c.page.getByText('No messages yet.')).toBeVisible();
    },
  },
  {
    name: 'chat-outcomes',
    mode: 'shell',
    kind: 'chat',
    states: ['complete', 'partial', 'stopped', 'unknown', 'failed'],
    async open(c) {
      await seed(c.shell!, {
        title: OUTCOMES_TITLE,
        at: NOW - 3 * 60 * MINUTE,
        rows: OUTCOME_ROWS,
      });
      await shellChat(c, OUTCOMES_TITLE);
      await expect(c.page.locator('article[data-role="answer"]')).toHaveCount(7);
    },
  },
  {
    name: 'chat-streaming',
    mode: 'shell',
    kind: 'chat',
    states: ['streaming'],
    async open(c) {
      await start(c);
      await composer(c.page).waitFor();
      c.cleanups.push(() => c.rig.upstream.releaseStalled());
      c.rig.upstream.script([
        {
          kind: 'text',
          text: 'The change has three parts. First the loader, then the address check, and last the health check, which no longer needs a token.',
          chunks: 6,
          stallAfterChunks: 3,
        },
      ]);
      await composer(c.page).fill('Summarize the change in three parts.');
      await c.page.getByRole('button', { name: 'Send' }).click();
      await expect(c.page.getByRole('button', { name: /^Disconnect/ })).toBeVisible();
      await expect(c.page.locator('article[data-role="answer"]')).toContainText('The change');
      await expect(
        c.page.locator('article[data-role="answer"] [data-shape="flowing"]'),
      ).toBeVisible();
    },
  },
  {
    name: 'chat-many',
    mode: 'shell',
    kind: 'chat',
    async open(c) {
      // Sixty-odd conversations over three weeks: today, yesterday, earlier; long names among them.
      let n = 0;
      for (let i = 0; i < 64; i++) {
        const title =
          i % 9 === 4
            ? LONG_TITLES[((i / 9) % LONG_TITLES.length) | 0]!
            : `${PLAIN_TITLES[i % PLAIN_TITLES.length]!}${i >= PLAIN_TITLES.length ? ` ${i}` : ''}`;
        const at =
          NOW - (i < 6 ? i * 40 * MINUTE : i < 12 ? DAY + i * MINUTE : (2 + (i % 19)) * DAY);
        await seed(c.shell!, {
          title,
          at,
          rows: n++ % 5 === 0 ? [you('A question.'), reply('An answer.', 'complete')] : [],
        });
      }
      await seed(c.shell!, {
        title: LONG_TITLES[0]!,
        route: `route:${'a-route-with-a-long-name-'.repeat(3)}x`.slice(0, 80),
        at: NOW - MINUTE,
        rows: [you('A question.'), reply('An answer.', 'complete')],
      });
      await start(c);
      await composer(c.page).waitFor();
      await openConversation(c.page, LONG_TITLES[0]!);
      await expect(c.page.locator('article[data-role="answer"]')).toHaveCount(1);
    },
  },
  {
    name: 'chat-long-content',
    mode: 'shell',
    kind: 'chat',
    async open(c) {
      await seed(c.shell!, {
        title: 'Words that do not break',
        at: NOW - 2 * 60 * MINUTE,
        rows: LONG_ROWS,
      });
      await shellChat(c, 'Words that do not break');
    },
  },
  {
    name: 'chat-ja-prose',
    mode: 'shell',
    kind: 'chat',
    async open(c) {
      await seed(c.shell!, { title: '変更の要点の説明', at: NOW - 2 * 60 * MINUTE, rows: JA_ROWS });
      await shellChat(c, '変更の要点の説明');
    },
  },
  {
    name: 'chat-relay-lost',
    mode: 'shell',
    kind: 'chat',
    async open(c) {
      await seed(c.shell!, {
        title: OUTCOMES_TITLE,
        at: NOW - 3 * 60 * MINUTE,
        rows: OUTCOME_ROWS.slice(0, 2),
      });
      await shellChat(c, OUTCOMES_TITLE);
      await c.rig.relay.kill();
      await expect(c.page.getByText('Relay is not answering.')).toBeVisible();
    },
  },
  {
    name: 'dialog-delete',
    mode: 'shell',
    kind: 'dialog',
    async open(c) {
      await seed(c.shell!, {
        title: OUTCOMES_TITLE,
        at: NOW - 3 * 60 * MINUTE,
        rows: OUTCOME_ROWS.slice(0, 2),
      });
      await shellChat(c, OUTCOMES_TITLE);
      await this.reopen!(c);
    },
    async reopen(c) {
      await openIndex(c.page);
      await c.page
        .getByRole('button', { name: new RegExp(`^(Delete|削除): ${OUTCOMES_TITLE}`) })
        .click();
      await expect(c.page.getByRole('dialog')).toBeVisible();
    },
  },
  {
    name: 'dialog-delete-all',
    mode: 'shell',
    kind: 'dialog',
    async open(c) {
      await seed(c.shell!, {
        title: OUTCOMES_TITLE,
        at: NOW - 3 * 60 * MINUTE,
        rows: OUTCOME_ROWS.slice(0, 2),
      });
      await seed(c.shell!, { title: 'Monday stand-up', at: NOW - DAY, rows: [] });
      await shellChat(c, OUTCOMES_TITLE);
      await this.reopen!(c);
    },
    async reopen(c) {
      await openIndex(c.page);
      await c.page.getByRole('button', { name: /^(Delete all|すべて削除)$/ }).click();
      await expect(c.page.getByRole('dialog')).toBeVisible();
    },
  },
];

export const scene = (name: string): Scene => {
  const s = SCENES.find((x) => x.name === name);
  if (!s) throw new Error(`no scene ${name}`);
  return s;
};

// ---------------------------------------------------------------------------------------------------------
// Tests over the scenes

/** Puts the page in a language and a theme with the screen's own keys (no reload: the scene keeps its state). */
export async function look(page: Page, theme: Theme, lang: Lang): Promise<void> {
  await setLang(page, lang);
  await setTheme(page, theme);
}

/** As `look`, for a scene that may have a dialog open: the dialog is closed (Escape), the keys pressed, the dialog opened again. */
export async function lookIn(s: Scene, c: Ctx, theme: Theme, lang: Lang): Promise<void> {
  if (s.kind !== 'dialog') return look(c.page, theme, lang);
  await c.page.keyboard.press('Escape');
  await expect(c.page.getByRole('dialog')).toHaveCount(0);
  await look(c.page, theme, lang);
  await s.reopen!(c);
}

/**
 * Registers one test per scene (of the kinds asked for). The body gets the scene already open and a
 * `Ctx`; what the scene started is shut down when the body returns or throws.
 */
export function eachScene(
  o: { title: (s: Scene) => string; pick?: (s: Scene) => boolean; timeoutMs?: number },
  body: (s: Scene, c: Ctx) => Promise<void>,
): void {
  const pick = o.pick ?? (() => true);
  const timeout = o.timeoutMs ?? 120_000;
  for (const s of SCENES.filter(pick)) {
    const run = async (c: Omit<Ctx, 'cleanups'>) => {
      const ctx: Ctx = { ...c, cleanups: [] };
      try {
        await s.open(ctx);
        await body(s, ctx);
      } finally {
        for (const f of ctx.cleanups.reverse()) await f();
      }
    };
    if (s.mode === 'web') {
      test(o.title(s), async ({ page, rig, watch }) => {
        test.setTimeout(timeout);
        await run({ page, rig, watch, shell: undefined });
      });
    } else {
      test(o.title(s), async ({ page, rig, watch, shell }) => {
        test.setTimeout(timeout);
        await run({ page, rig, watch, shell });
      });
    }
  }
}
