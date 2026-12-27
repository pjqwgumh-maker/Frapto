// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Cord, type CordState } from '../components/Cord';
import { Dialog } from '../components/Dialog';
import { EmptyState } from '../components/EmptyState';
import { Field, controlClass } from '../components/Field';
import { Lamp, type LampState } from '../components/Lamp';
import { ListenLine } from '../components/ListenLine';
import { Mono } from '../components/Mono';
import { Slip } from '../components/Slip';
import { Strip } from '../components/Strip';
import { Tick, type TickKind } from '../components/Tick';
import { rackIcons, type RackIconName } from '../icons/rack';
import { CordTerminalIcon } from '../icons/terminal';
import { setTheme } from '../theme';
import './gallery.css';

export type GalleryLang = 'ja' | 'en';

// The specimen page has its own small dictionary: @frapto/ui carries no i18n.
const dict = {
  en: {
    title: 'Design language',
    lede: 'Every state of every primitive, set in a fragment of the patch panel.',
    rack: {
      dashboard: 'Dashboard',
      providers: 'Providers',
      routes: 'Routes',
      models: 'Models',
      test: 'Test',
      logs: 'Logs',
      usage: 'Usage (not available yet)',
      settings: 'Settings',
      nav: 'Main navigation',
    },
    lamps: 'Keys',
    lampsNote: 'Each state is a shape and a word. Colour only repeats it.',
    state: {
      ok: 'Healthy',
      cooling: 'Cooling down',
      invalid: 'Key rejected',
      disabled: 'Turned off',
      down: 'Unreachable',
      degraded: 'Slow',
      unknown: 'Not checked yet',
    } satisfies Record<LampState, string>,
    latency: 'ms',
    band: 'Recent requests',
    bandNote: 'One tick per request, newest on the right. A fork means a fallback served it.',
    tick: { ok: 'Served', fallback: 'Served after a fallback', failed: 'Failed' },
    patch: 'Route patch',
    patchNote: 'The order of the targets is the order of attempts. Blue is resting.',
    inlet: 'Route name',
    buttons: 'Actions',
    save: 'Save key and test the connection',
    cancel: 'Cancel',
    remove: 'Remove this key',
    skip: 'Skip for now',
    saving: 'Testing the connection',
    unavailable: 'Not available',
    fields: 'Forms',
    keyName: 'Key name',
    keyHint: 'Shown in lists. Letters, digits and hyphens.',
    keyValue: 'Key value',
    keyValueError: 'This key was rejected by the provider. Check the value and save it again.',
    baseUrl: 'Base URL',
    baseUrlValue: 'https://api.example.test/v1',
    banners: 'Notices',
    info: 'Relay started',
    infoBody: 'Listening on 127.0.0.1. The token is read from relay.json.',
    warn: 'Showing the last known state',
    warnBody: 'The connection dropped. Changes are disabled until it returns.',
    error: 'The configuration changed elsewhere',
    errorBody: 'Compare your edit with the latest version, then apply or discard it.',
    reload: 'Reload latest',
    empty: 'Empty screen',
    emptyTitle: 'No providers yet',
    emptyBody: 'Add the first provider to start routing requests.',
    emptyAction: 'Add a provider',
    dialog: 'Dialog',
    open: 'Open the dialog',
    dialogTitle: 'Remove this key',
    dialogBody: 'Requests that used this key move on to the next target. This cannot be undone.',
    close: 'Close',
    theme: 'Theme',
    light: 'Light',
    dark: 'Dark',
    system: 'Follow the OS',
    slips: 'Assistant slips',
    slipsNote:
      "Everything the model wrote sits on a slip with a punched edge, a diamond and the word. Relay's own facts never do.",
    stamp: 'Assistant',
    stampProposal: 'Proposal',
    slipText:
      'The route fast skips groq because its key is cooling down, so requests go to openai.',
    slipProposal: 'Change one place in the configuration',
    slipCode:
      '[routes.fast]\ntargets = ["groq/llama-3.3-70b-versatile-with-a-very-long-descriptive-model-name-2026", "openai/gpt-4o-mini"]',
    slipAct: 'Review in the config editor',
    you: 'You',
    youText: 'Why does fast go to openai?',
    listen: 'Line monitor',
    listenNote: 'Shown before anything is sent. Counts and a sentence, nothing hidden.',
    listenLabel: 'What will be sent',
    listenItems: [
      ['Config lines', '38'],
      ['Routes', '3'],
      ['Log entries', '20'],
      ['Values hidden', '2'],
      ['About', '1,900 tokens'],
    ],
    listenFull: 'See everything',
    listenSend: 'Send this',
    longKey: 'groq-personal-free-tier-key-with-a-very-long-descriptive-name-2026',
    longModel: 'accounts/fireworks/models/llama-v3p1-405b-instruct-long-context-extended',
  },
  ja: {
    title: 'デザイン言語',
    lede: 'すべての部品のすべての状態を、パッチ盤の断片に並べた見本ページです。',
    rack: {
      dashboard: 'ダッシュボード',
      providers: 'プロバイダー',
      routes: 'ルート',
      models: 'モデル',
      test: 'テスト',
      logs: 'ログ',
      usage: '利用量（まだ使えません）',
      settings: '設定',
      nav: 'メインナビゲーション',
    },
    lamps: 'キー',
    lampsNote: '状態は形と言葉で表します。色は繰り返しにすぎません。',
    state: {
      ok: '正常',
      cooling: '休止中',
      invalid: 'キーが拒否された',
      disabled: '無効',
      down: '接続できない',
      degraded: '遅い',
      unknown: '未確認',
    } satisfies Record<LampState, string>,
    latency: 'ms',
    band: '直近のリクエスト',
    bandNote:
      '1 リクエスト = 1 目盛、新しいものが右。先が分かれた目盛はフォールバックで処理されたものです。',
    tick: { ok: '成功', fallback: 'フォールバック後に成功', failed: '失敗' },
    patch: 'ルートのパッチ',
    patchNote: 'ターゲットの並びが、そのまま試行の順番です。青は休止中です。',
    inlet: 'ルート名',
    buttons: '操作',
    save: 'キーを保存して接続を確かめる',
    cancel: 'キャンセル',
    remove: 'このキーを削除する',
    skip: '今はスキップする',
    saving: '接続を確かめています',
    unavailable: '利用できません',
    fields: 'フォーム',
    keyName: 'キーの名前',
    keyHint: '一覧に表示されます。英数字とハイフンが使えます。',
    keyValue: 'キーの値',
    keyValueError:
      'このキーはプロバイダーに拒否されました。値を確認して、もう一度保存してください。',
    baseUrl: 'ベース URL',
    baseUrlValue: 'https://api.example.test/v1',
    banners: 'お知らせ',
    info: 'Relay を起動しました',
    infoBody: '127.0.0.1 で待ち受けています。トークンは relay.json から読み込みます。',
    warn: '最後に取得した状態を表示しています',
    warnBody: '接続が切れました。再接続するまで変更はできません。',
    error: '設定が別の場所で変更されました',
    errorBody: '最新の内容とあなたの変更を見比べて、再適用するか破棄してください。',
    reload: '最新を読み込む',
    empty: '空の画面',
    emptyTitle: 'まだプロバイダーがありません',
    emptyBody: '最初の 1 つを追加すると、リクエストの振り分けを始められます。',
    emptyAction: 'プロバイダーを追加する',
    dialog: 'ダイアログ',
    open: 'ダイアログを開く',
    dialogTitle: 'このキーを削除する',
    dialogBody: 'このキーを使っていたリクエストは次のターゲットに移ります。元に戻せません。',
    close: '閉じる',
    theme: 'テーマ',
    light: 'ライト',
    dark: 'ダーク',
    system: 'OS に合わせる',
    slips: 'アシスタントの伝票',
    slipsNote:
      'モデルが書いたものは、パンチ穴の縁・菱形・文字のある伝票に入ります。Relay 自身の事実は入りません。',
    stamp: 'Assistant',
    stampProposal: '提案',
    slipText: 'ルート fast は groq のキーが休止中のため、openai に流れています。',
    slipProposal: '設定を 1 か所変更します',
    slipCode:
      '[routes.fast]\ntargets = ["groq/llama-3.3-70b-versatile-とても長い説明的なモデル名-2026", "openai/gpt-4o-mini"]',
    slipAct: '設定エディタで確認する',
    you: 'あなた',
    youText: 'なぜ fast は openai に流れるの？',
    listen: '回線モニター',
    listenNote: '送る前に必ず見える内容です。件数と一文だけで、隠しごとはありません。',
    listenLabel: '送る内容',
    listenItems: [
      ['設定', '38 行'],
      ['ルート', '3'],
      ['ログ', '20 件'],
      ['伏せた値', '2'],
      ['約', '1,900 トークン'],
    ],
    listenFull: '全文を見る',
    listenSend: 'この内容で送る',
    longKey: 'groq-個人用-無料枠-とても長い説明的なキーの名前-2026',
    longModel: 'accounts/fireworks/models/llama-v3p1-405b-instruct-とても長いモデル名-long-context',
  },
} as const;

const rackOrder: RackIconName[] = [
  'dashboard',
  'providers',
  'routes',
  'models',
  'test',
  'logs',
  'usage',
  'settings',
];

const keyRows: { name: string; state: LampState; ms: number | null }[] = [
  { name: 'groq-main', state: 'ok', ms: 312 },
  { name: 'gemini-free', state: 'cooling', ms: null },
  { name: 'openrouter-a', state: 'invalid', ms: null },
  { name: 'mistral-spare', state: 'disabled', ms: null },
  { name: 'local-ollama', state: 'down', ms: null },
  { name: 'together-ai', state: 'degraded', ms: 2480 },
  { name: 'fireworks-new', state: 'unknown', ms: null },
];

// Deterministic request band: mostly served, some fallbacks, a few failures.
const band: TickKind[] = Array.from({ length: 56 }, (_, i) =>
  i % 17 === 5 ? 'failed' : i % 7 === 3 ? 'fallback' : 'ok',
);

const ROW = 52;
const CORD_W = 220;

const targets: { name: string; state: CordState; lamp: LampState }[] = [
  { name: 'groq / llama-3.3-70b', state: 'active', lamp: 'ok' },
  { name: 'gemini / gemini-2.0-flash', state: 'resting', lamp: 'cooling' },
  { name: 'longModel', state: 'idle', lamp: 'ok' },
];

export function Gallery({ lang }: { lang: GalleryLang }) {
  const t = dict[lang];
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<RackIconName>('routes');

  return (
    <div className="gal">
      <nav className="gal-rack" aria-label={t.rack.nav}>
        <ul>
          {rackOrder.map((name) => {
            const Icon = rackIcons[name];
            const disabled = name === 'usage';
            return (
              <li key={name}>
                <button
                  type="button"
                  className="gal-rack__item"
                  title={t.rack[name]}
                  aria-current={current === name ? 'page' : undefined}
                  aria-disabled={disabled ? 'true' : undefined}
                  onClick={() => !disabled && setCurrent(name)}
                >
                  <Icon />
                  <span className="fr-sr">{t.rack[name]}</span>
                  {name === 'providers' && (
                    <span className="gal-rack__lamp">
                      <Lamp state="cooling" label={t.state.cooling} compact />
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <main className="gal-main">
        <h1>{t.title}</h1>
        <p className="gal-lede">{t.lede}</p>

        <section aria-labelledby="gal-keys">
          <h2 id="gal-keys">{t.lamps}</h2>
          <p className="gal-note">{t.lampsNote}</p>
          <ul className="gal-list">
            {keyRows.map((row, i) => (
              <Strip as="li" key={row.name} selected={i === 0}>
                <Mono className="gal-key">{row.name}</Mono>
                <span className="gal-lamp">
                  <Lamp state={row.state} label={t.state[row.state]} />
                </span>
                <span className="fr-strip__grow" />
                <span className="fr-strip__meta">
                  {row.ms === null ? '–' : <Mono>{`${row.ms} ${t.latency}`}</Mono>}
                </span>
              </Strip>
            ))}
            <Strip as="li">
              <Mono className="gal-key">{t.longKey}</Mono>
              <span className="fr-strip__grow">{t.longModel}</span>
              <Lamp state="ok" label={t.state.ok} compact />
            </Strip>
          </ul>
        </section>

        <section aria-labelledby="gal-band">
          <h2 id="gal-band">{t.band}</h2>
          <p className="gal-note">{t.bandNote}</p>
          <div className="gal-band">
            {band.map((kind, i) => (
              <Tick key={i} kind={kind} label={t.tick[kind]} />
            ))}
          </div>
          <div className="gal-band-legend" aria-hidden="true">
            {(['ok', 'fallback', 'failed'] as const).map((k) => (
              <span key={k}>
                <Tick kind={k} label={t.tick[k]} />
                {t.tick[k]}
              </span>
            ))}
          </div>
        </section>

        <section aria-labelledby="gal-patch">
          <h2 id="gal-patch">{t.patch}</h2>
          <p className="gal-note">{t.patchNote}</p>
          <div className="gal-patch">
            <div className="gal-patch__col">
              <div className="gal-patch__row">
                <Mono className="fr-strip__grow">default</Mono>
                <span className="gal-patch__jack" />
              </div>
            </div>
            <svg
              className="gal-patch__cords"
              width={CORD_W}
              height={ROW * targets.length}
              viewBox={`0 0 ${CORD_W} ${ROW * targets.length}`}
              aria-hidden="true"
              focusable="false"
            >
              {targets.map((target, i) => (
                <Cord
                  key={i}
                  from={{ x: 0, y: ROW / 2 }}
                  to={{ x: CORD_W, y: ROW * i + ROW / 2 }}
                  state={target.state}
                />
              ))}
            </svg>
            <div className="gal-patch__col">
              {targets.map((target, i) => (
                <div
                  key={i}
                  className="gal-patch__row gal-patch__target"
                  data-selected={i === 0 ? 'true' : undefined}
                >
                  <CordTerminalIcon size={18} />
                  <Mono className="gal-patch__order">{i + 1}</Mono>
                  <Mono
                    className="fr-strip__grow"
                    title={target.name === 'longModel' ? t.longModel : target.name}
                  >
                    {target.name === 'longModel' ? t.longModel : target.name}
                  </Mono>
                  <Lamp state={target.lamp} label={t.state[target.lamp]} compact />
                </div>
              ))}
            </div>
          </div>
        </section>

        <section aria-labelledby="gal-slips">
          <h2 id="gal-slips">{t.slips}</h2>
          <p className="gal-note">{t.slipsNote}</p>
          <div className="gal-slips">
            <Slip speaker="assistant" label={t.stamp}>
              <p>{t.slipText}</p>
            </Slip>
            <Slip speaker="proposal" label={t.stampProposal}>
              <p>{t.slipProposal}</p>
              <pre>{t.slipCode}</pre>
              <Button variant="secondary">{t.slipAct}</Button>
            </Slip>
            <div className="gal-you">
              <span className="gal-you__who">{t.you}</span>
              <p>{t.youText}</p>
            </div>
          </div>
        </section>

        <section aria-labelledby="gal-listen">
          <h2 id="gal-listen">{t.listen}</h2>
          <p className="gal-note">{t.listenNote}</p>
          <div className="gal-slips">
            <ListenLine
              label={t.listenLabel}
              items={t.listenItems.map(([label, value]) => ({ label, value }))}
            >
              <Button variant="quiet">{t.listenFull}</Button>
              <Button variant="primary">{t.listenSend}</Button>
            </ListenLine>
          </div>
        </section>

        <section aria-labelledby="gal-buttons">
          <h2 id="gal-buttons">{t.buttons}</h2>
          <div className="gal-row">
            <Button variant="primary" busy={busy} onClick={() => setBusy(true)}>
              {busy ? t.saving : t.save}
            </Button>
            <Button variant="secondary" onClick={() => setBusy(false)}>
              {t.cancel}
            </Button>
            <Button variant="danger" onClick={() => setOpen(true)}>
              {t.remove}
            </Button>
            <Button variant="quiet">{t.skip}</Button>
            <Button variant="secondary" disabled>
              {t.unavailable}
            </Button>
          </div>
        </section>

        <section aria-labelledby="gal-fields">
          <h2 id="gal-fields">{t.fields}</h2>
          <div className="gal-fields">
            <Field label={t.keyName} hint={t.keyHint}>
              {(id, aria) => (
                <input
                  id={id}
                  className={controlClass}
                  data-mono="true"
                  defaultValue="groq-main"
                  {...aria}
                />
              )}
            </Field>
            <Field label={t.keyValue} error={t.keyValueError}>
              {(id, aria) => (
                <input
                  id={id}
                  className={controlClass}
                  data-mono="true"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  {...aria}
                />
              )}
            </Field>
            <Field label={t.baseUrl}>
              {(id, aria) => (
                <input
                  id={id}
                  className={controlClass}
                  data-mono="true"
                  defaultValue={t.baseUrlValue}
                  {...aria}
                />
              )}
            </Field>
          </div>
        </section>

        <section aria-labelledby="gal-banners">
          <h2 id="gal-banners">{t.banners}</h2>
          <div className="gal-stack">
            <Banner tone="info" title={t.info}>
              {t.infoBody}
            </Banner>
            <Banner tone="warn" title={t.warn}>
              {t.warnBody}
            </Banner>
            <Banner
              tone="error"
              title={t.error}
              actions={<Button variant="secondary">{t.reload}</Button>}
            >
              {t.errorBody}
            </Banner>
          </div>
        </section>

        <section aria-labelledby="gal-empty">
          <h2 id="gal-empty">{t.empty}</h2>
          <EmptyState
            title={t.emptyTitle}
            body={t.emptyBody}
            action={<Button variant="primary">{t.emptyAction}</Button>}
          />
        </section>

        <section aria-labelledby="gal-dialog">
          <h2 id="gal-dialog">{t.dialog}</h2>
          <Button variant="secondary" onClick={() => setOpen(true)}>
            {t.open}
          </Button>
          <Dialog
            open={open}
            title={t.dialogTitle}
            closeLabel={t.close}
            onClose={() => setOpen(false)}
          >
            <p className="fr-prose">{t.dialogBody}</p>
            <div className="gal-row">
              <Button variant="danger" onClick={() => setOpen(false)}>
                {t.remove}
              </Button>
              <Button variant="secondary" onClick={() => setOpen(false)}>
                {t.cancel}
              </Button>
            </div>
          </Dialog>
        </section>

        <section aria-labelledby="gal-theme">
          <h2 id="gal-theme">{t.theme}</h2>
          <div className="gal-row">
            <Button variant="secondary" onClick={() => setTheme('light')}>
              {t.light}
            </Button>
            <Button variant="secondary" onClick={() => setTheme('dark')}>
              {t.dark}
            </Button>
            <Button variant="secondary" onClick={() => setTheme('system')}>
              {t.system}
            </Button>
          </div>
        </section>
      </main>
    </div>
  );
}
