// SPDX-License-Identifier: Apache-2.0
import { useState } from 'react';
import type { FallbackReason } from '../chat/stamp';
import type { EntryStatus } from '../store/types';
import { Cord } from './Cord';
import { Entry } from './Entry';
import { GalleryTickets } from './GalleryTickets';
import { Key } from './Key';
import { Stamp, type StampLabels } from './Stamp';
import './gallery.css';

/**
 * A fixed string that only this file holds. `scripts/check-no-gallery.mjs` looks for it in the shipped
 * bundle, so the specimen page cannot end up in a build without anyone noticing.
 */
export const GALLERY_MARK = 'frapto:ledger-gallery';

export type GalleryLang = 'ja' | 'en';

// The specimen page has its own small dictionary: these primitives carry no i18n (the screens pass words in).
const dict = {
  en: {
    title: 'Call ledger',
    lede: 'The design primitives of the chat screen, as one sheet of paper: entries, the cord in the margin, the stamp and the key.',
    sample: 'A conversation',
    you: 'You',
    answer: 'Answer',
    q1: 'Summarise the diff below in three lines.',
    a1: [
      'The change has three parts.',
      'The config loader now reads the file once. Retries no longer reset the counter. The tests cover both.',
    ],
    q2: 'Now the same for the migration.',
    a2: 'The migration adds one column and backfills it in batches of 500 rows. It can be re-run safely.',
    q3: 'Draft the release note.',
    a3: 'Release notes. Frapto Desktop now keeps every conversation on this computer and shows which route answered',
    cordTitle: 'The cord says how the call went',
    cordNote:
      'Four drawings, each with its word. The colour only repeats what the line already shows.',
    shapes: {
      solid: 'Unbroken line',
      flowing: 'Dots running down',
      cut: 'Line cut at a cross',
      unknown: 'Dashed, with a question mark',
    },
    words: {
      idle: 'Ready',
      waiting: 'Sending',
      streaming: 'Answering',
      pending: 'Sending',
      complete: 'Complete',
      partial: 'Cut off',
      stopped: 'Stopped',
      failed: 'Failed',
      unknown: 'Unknown',
    } satisfies Record<string, string>,
    stampTitle: 'The stamp says where the answer came from',
    stampNote:
      'One line under the answer: route, target, attempts, the reason for a fallback, the time.',
    stampLabels: {
      route: 'Route',
      target: 'Target',
      attempts: (n: number) => (n === 1 ? '1 attempt' : `${n} attempts`),
      elapsed: (s: string) => `${s} s`,
      fallback: {
        rate_limited: 'fell back: rate limited',
        timeout: 'fell back: timed out',
        upstream_error: 'fell back: provider error',
        unavailable: 'fell back: unavailable',
        other: 'fell back: other reason',
      } satisfies Record<FallbackReason, string>,
    } satisfies StampLabels,
    keyTitle: 'The key sends, then disconnects',
    keyNote:
      'While an answer is running, the same place holds the disconnect key. Press it to try.',
    send: 'Send',
    disconnect: 'Disconnect',
    disconnectHint: 'Stops waiting only. The relay may keep working.',
    draft: 'Message',
    sendDisabled: 'Send (nothing to send)',
    shapeCaption: 'Shape',
  },
  ja: {
    title: '通話台帳',
    lede: 'チャット画面の部品を一枚の紙の上に並べます。エントリ、余白の回線、刻印、送信キーです。',
    sample: '会話の例',
    you: 'あなた',
    answer: '応答',
    q1: '下の差分を 3 行で要約して。',
    a1: [
      '変更は 3 点です。',
      '設定ファイルの読み込みを 1 回にしました。再試行でカウンターが戻らなくなりました。テストは両方を確かめています。',
    ],
    q2: '同じように、マイグレーションも。',
    a2: 'マイグレーションは列を 1 つ足し、500 行ずつ埋め戻します。何度実行しても安全です。',
    q3: 'リリースノートの下書きを作って。',
    a3: 'リリースノート。Frapto Desktop は、会話をすべてこのパソコンに保存し、どの経路が答えたかを示すようになりました',
    cordTitle: '回線は、通話の結末を形で示します',
    cordNote:
      '4 つの形に、それぞれ語が付きます。色は、線がすでに示していることを繰り返すだけです。',
    shapes: {
      solid: 'つながった線',
      flowing: '点が流れる線',
      cut: '途中で切れた線',
      unknown: '？の付いた破線',
    },
    words: {
      idle: '待機',
      waiting: '送信中',
      streaming: '応答中',
      pending: '送信中',
      complete: '完了',
      partial: '切断',
      stopped: '停止',
      failed: '失敗',
      unknown: '結果不明',
    } satisfies Record<string, string>,
    stampTitle: '刻印は、答えの出どころを示します',
    stampNote: '応答の下に 1 行。経路、target、試行回数、フォールバックの理由、所要時間です。',
    stampLabels: {
      route: '経路',
      target: 'target',
      attempts: (n: number) => `${n} 回`,
      elapsed: (s: string) => `${s} 秒`,
      fallback: {
        rate_limited: '切替: 制限',
        timeout: '切替: 時間切れ',
        upstream_error: '切替: 提供元の不具合',
        unavailable: '切替: 利用不可',
        other: '切替: その他',
      } satisfies Record<FallbackReason, string>,
    } satisfies StampLabels,
    keyTitle: '送信キーは、実行中は切断キーになります',
    keyNote: '応答が走っている間は、同じ位置に切断キーが出ます。押して試せます。',
    send: '送信',
    disconnect: '切断',
    disconnectHint: '待つのを止めるだけです。Relay 側の処理は続くことがあります。',
    draft: 'メッセージ',
    sendDisabled: '送信（送る内容がありません）',
    shapeCaption: '形',
  },
} as const;

type Dict = (typeof dict)[GalleryLang];

const CORD_STATES = ['streaming', 'complete', 'partial', 'stopped', 'failed', 'unknown'] as const;

export function Gallery({ lang }: { lang: GalleryLang }) {
  const d: Dict = dict[lang];
  // The last answer of the sample is the live one: the key below it starts and stops it.
  const [live, setLive] = useState<'streaming' | 'stopped'>('streaming');
  const words = d.words as Record<EntryStatus | 'streaming' | 'idle' | 'waiting', string>;
  const shapeOf = {
    streaming: 'flowing',
    complete: 'solid',
    partial: 'cut',
    stopped: 'cut',
    failed: 'cut',
    unknown: 'unknown',
  } as const;

  return (
    <main className="fd-gal" lang={lang} data-gallery={GALLERY_MARK}>
      <header className="fd-gal__head">
        <h1>{d.title}</h1>
        <p>{d.lede}</p>
      </header>

      <section aria-labelledby="fd-gal-sample">
        <h2 id="fd-gal-sample">{d.sample}</h2>
        <div className="fd-gal__ledger">
          <Entry role="user" speaker={d.you} time="10:42">
            <p>{d.q1}</p>
          </Entry>
          <Entry
            role="answer"
            speaker={d.answer}
            time="10:42"
            cord={<Cord state="complete" label={words.complete} />}
            foot={
              <Stamp
                labels={d.stampLabels}
                elapsedMs={1840}
                stamp={{ route: 'fast', target: 'openai/gpt-4o-mini', attempts: 1 }}
              />
            }
          >
            <p>{d.a1[0]}</p>
            <p>{d.a1[1]}</p>
          </Entry>
          <Entry role="user" speaker={d.you} time="10:44">
            <p>{d.q2}</p>
          </Entry>
          <Entry
            role="answer"
            speaker={d.answer}
            time="10:44"
            cord={<Cord state="complete" label={words.complete} />}
            foot={
              <Stamp
                labels={d.stampLabels}
                elapsedMs={4210}
                stamp={{
                  route: 'fast',
                  target: 'anthropic/claude-haiku',
                  attempts: 2,
                  fallbackReason: 'rate_limited',
                }}
              />
            }
          >
            <p>{d.a2}</p>
          </Entry>
          <Entry role="user" speaker={d.you} time="10:47">
            <p>{d.q3}</p>
          </Entry>
          <Entry
            role="answer"
            speaker={d.answer}
            time="10:47"
            cord={<Cord state={live} label={words[live]} />}
          >
            <p>{d.a3}</p>
          </Entry>
        </div>
        <div className="fd-gal__composer">
          <textarea className="fd-gal__field" rows={2} aria-label={d.draft} />
          {live === 'streaming' ? (
            <Key
              kind="disconnect"
              label={d.disconnect}
              hint={d.disconnectHint}
              onPress={() => setLive('stopped')}
            />
          ) : (
            <Key kind="send" label={d.send} onPress={() => setLive('streaming')} />
          )}
        </div>
      </section>

      <section aria-labelledby="fd-gal-cord">
        <h2 id="fd-gal-cord">{d.cordTitle}</h2>
        <p className="fd-gal__note">{d.cordNote}</p>
        <ul className="fd-gal__cords">
          {CORD_STATES.map((state) => (
            <li key={state} className="fd-gal__cell">
              <div className="fd-gal__cordbox">
                <Cord state={state} label={words[state]} />
              </div>
              <p className="fd-gal__caption">{d.shapes[shapeOf[state]]}</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="fd-gal-stamp">
        <h2 id="fd-gal-stamp">{d.stampTitle}</h2>
        <p className="fd-gal__note">{d.stampNote}</p>
        <div className="fd-gal__stamps">
          <Stamp
            labels={d.stampLabels}
            elapsedMs={1840}
            stamp={{ route: 'fast', target: 'openai/gpt-4o-mini', attempts: 1 }}
          />
          <Stamp
            labels={d.stampLabels}
            elapsedMs={9320}
            stamp={{
              route: 'frapto/auto',
              target: 'google/gemini-2.5-flash',
              attempts: 3,
              fallbackReason: 'timeout',
            }}
          />
          <Stamp labels={d.stampLabels} stamp={{ route: 'fast', target: 'openai/gpt-4o-mini' }} />
        </div>
      </section>

      <section aria-labelledby="fd-gal-key">
        <h2 id="fd-gal-key">{d.keyTitle}</h2>
        <p className="fd-gal__note">{d.keyNote}</p>
        <div className="fd-gal__keys">
          <Key kind="send" label={d.send} onPress={() => undefined} />
          <Key kind="send" label={d.send} disabled onPress={() => undefined} />
          <Key
            kind="disconnect"
            label={d.disconnect}
            hint={d.disconnectHint}
            onPress={() => undefined}
          />
        </div>
      </section>

      <GalleryTickets lang={lang} />
    </main>
  );
}
