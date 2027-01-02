# Frapto Desktop Phase 4a（チャット画面）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development（推奨）または superpowers:executing-plans で、タスク単位に実装する。ステップはチェックボックス（`- [ ]`）で追跡する。
>
> **UI タスク（本文で **UI タスク** と印を付けたもの）は必須:** 実装前に `frontend-design:frontend-design` スキルを呼び出し、下の「Design plan」を拘束力のある設計として従う。スクリーンショットの批評（「共通 UI 手順」）を省略してはならない。批評の無いコミットはレビューで差し戻す。
>
> **この計画は計画のみ（コードなし）。** Go（`relay/`）と `spec/` は凍結。`docs/superpowers/plans/` の本ファイル以外は、実装タスクの中で初めて変更する。push はしない。

**Goal:** 新アプリ `apps/desktop`（Frapto Desktop）の第 1 段階として、**チャット画面だけ**を作る。(1) 動作中の Relay に接続する、または同梱 Relay の起動を申し出る。(2) 会話を Desktop 自身の SQLite（`data/desktop.db`、Relay の DB とは別）に保存する。(3) Relay 経由でストリーミングのチャットをする（ルート選択、停止ボタン、部分応答の扱い、結果不明の扱い）。(4) 秘密情報の扱いは Relay Desktop と同じ水準にする。コーディング画面（app-server 型）は **Phase 4b** で、本計画の対象外。

**Architecture:** 3 層。**(a) WebView（React 19 + Vite、Tauri でも素のブラウザでも動く）** は、`@frapto/relay-client/browser`（新設するブラウザ安全な入口、注入された `fetch` でストリーム）、`@frapto/agent-core/browser`（表示サニタイズ）、`@frapto/api-client`（Admin API の読み取り）だけを使う。Node 専用コード（`node:http`、`Buffer`、`node:fs`）は WebView に入れない。**(b) 保存層** は TS の `ConversationStore` インターフェースで、`MemoryStore`（単体テストと Playwright の web モード）と `TauriStore`（`invoke` 経由）の 2 実装。本番の実体は Tauri 非依存の Rust crate `desktop-store`（`rusqlite`、bundled SQLite）で、WebView には**任意 SQL を許さない狭い `store_*` コマンド**だけを公開する。**(c) Tauri シェル**（`apps/desktop/src-tauri`）は、Relay Desktop の `relay-link` crate をパス依存で再利用して Relay を発見・起動し、`desktop-store` を包む。TS の `MemoryStore` と Rust の `desktop-store` は、同じ JSON の**契約ベクタ**を両方で実行して乖離を防ぐ。

**Tech Stack:** pnpm ワークスペース（`apps/*` に自動で入る）、TypeScript 5.9.3、React 19.3.1、Vite 8.4.4、Tailwind 4.3.5、vitest 5.1.2 + jsdom、Playwright 1.63.0（`--workers=2`）、`@tauri-apps/api` 2.13.0、Tauri 2.13.1、i18next 27.2.15 / react-i18next 18.0.4。**新しい npm 依存は追加しない**（バージョンは relay-desktop と完全一致のピン止め。ワークスペース参照は除く）。**新しい Rust 依存は `rusqlite =0.43.0`（`bundled`）のみ**（推移的に `libsqlite3-sys`。ほかは relay-desktop が既にピンしている crate）。SQLite は Node 側では使わない（`node:sqlite` は本サンドボックスの Node 22.23 で動くが WebView では使えないので、契約ベクタの突き合わせにも使わない）。

---

## 計画時の判断（決定事項）

仕様が曖昧な点は安全側に倒して決めた。実装者は変更せず、変えたくなったら止まって報告する。

| ID  | 論点                        | 決定                                                                                                                                                                                                                                                                                                                                                             | 理由 / 捨てた案                                                                                                                                                                      |
| --- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | 4a の範囲                   | チャット画面のみ。会話一覧、ストリーミング、ルート選択、停止、部分応答、結果不明。添付、`/image`、`/video`、検索トグル、ツール呼び出し、Markdown のコード強調表示、プロバイダ設定ウィザードは **4a-2（後続）**                                                                                                                                                    | Desktop は追加機能（bonus）なので小さく安全に。仕様 §13 の 4a のうち「Relay 検出」と「ストリーム」を先に固める                                                                        |
| D2  | 保存先                      | SQLite（`rusqlite` bundled）を Tauri 非依存の crate `desktop-store` に置き、狭い `store_*` コマンドで公開。TS は `ConversationStore` + `MemoryStore` / `TauriStore`。ファイルは `<app data>/data/desktop.db`（Unix は 0600、ディレクトリ 0700）。WAL、`secure_delete=ON`、バージョン付きマイグレーション                                                           | 仕様 §8.1 が「Desktop 自身の SQLite」。Rust crate は `cargo test` が本サンドボックスで通ると確認済み（gcc + bundled SQLite）ので、Tauri のネイティブビルド無しでテストできる         |
| D3  | 捨てた保存案                | IndexedDB（SQLite ではない。WebView プロファイルに依存し消去されやすい）、sql.js（CSP に `wasm-unsafe-eval` が要る）、`tauri-plugin-sql`（WebView に任意 SQL の権限を与える）、`node:sqlite`（WebView に Node が無い）                                                                                                                                              | 下の「アプローチの検討」                                                                                                                                                             |
| D4  | WebView でのストリーム      | `@frapto/relay-client` に**ブラウザ安全な入口 `@frapto/relay-client/browser`** を足す。`Buffer` を `TextEncoder` / `Uint8Array` に置換し、`proxyFreeFetch`（`node:http`）を `chat.ts` から外す。既存の Node 入口の挙動は変えない（既存テスト全通過が条件）                                                                                                         | relay-client は現状 Node 専用（`directFetch.ts`、`discovery.ts`、`media.ts` が `node:*`、`chat.ts` が `Buffer`）。WebView は import できない。エージェントコアの `browser.ts` と同じ作法 |
| D5  | Relay の発見                | WebView は発見しない。Tauri シェルが `relay-link`（パス依存）で、環境変数 → `relay.json` + health の順に探し、結果 `{base_url, token, mode}` だけを返す。web モード（開発と E2E）は URL とトークンの手入力（メモリのみ、`VITE_WEB_MODE=1` のビルドにだけ存在）                                                                                                    | 仕様 §4.2。トークンをファイル経路から WebView に渡す経路を 1 本にする                                                                                                                |
| D6  | 起動の扱い                  | Relay が見つからないとき**自動では起動しない**。ゲート画面に「同梱 Relay を起動」ボタンを出し、押されたときだけ sidecar を起動（`relay_start`）。起動した Relay は Desktop 終了時に止める（`owned`）                                                                                                                                                              | 仕様は「起動を申し出る」。勝手にプロセスを増やさない（no auto-approve の精神）                                                                                                       |
| D7  | ルート選択                  | 選択肢は `frapto/auto` と Admin API から読んだルート名（`route:<name>`）のみ。`provider/model` の自由入力は 4a では出さない。ルート名と target 名は表示前に形式検査（`^[A-Za-z0-9._:/@-]{1,80}$`）し、外れたら「(名前を表示できません)」                                                                                                                             | ピア（Relay 設定）由来の文字列をそのまま出さない                                                                                                                                     |
| D8  | 文脈の作り方                | Relay へ送る履歴は「**完了した往復**（ユーザー入力 + `complete` の応答）」と今回のユーザー入力だけ。`partial` / `stopped` / `unknown` / `failed` の応答、およびその入力は送らない（台帳には「文脈には送られません」と表示）。文脈の上限は 48,000 文字（古い往復から落とす。落としたら台帳に「ここより前は送られていません」の線）                                    | 結果不明や部分の文を次のリクエストに混ぜない。Anthropic 型の役割交互制約にも安全                                                                                                     |
| D9  | 停止と結果不明              | 停止は `AbortController` でページ側の待ちを切るだけ。Relay / 上流は続行して課金され得る、と固定文で伝える。504・408・502、ネットワーク断、`StreamInterrupted` は「**結果不明**」として自動再試行しない。途中で切れたら届いた分を `partial` で保存・表示                                                                                                                      | 2b 計画と `packages/relay-client` の契約。再試行は二重課金になり得る                                                                                                                 |
| D10 | 保存する状態                | エントリの `status`: `pending`（送信中）/`complete`/`partial`/`stopped`/`unknown`/`failed`。ストリーム中のチェックポイントは作らない（書き込みは開始時と終了時のみ）。起動時に `pending` が残っていれば `unknown` に直す（`store_recover_pending`）                                                                                                                  | クラッシュ後に「完了したように見える」状態を残さない                                                                                                                                 |
| D11 | 上限                        | 入力 1 件 ≤ 32,000 文字、応答 1 件 ≤ 256 KiB（超過分は切り捨てて `partial` 扱い + 「長さの上限」表示）、タイトル ≤ 120 文字、会話 ≤ 1,000、1 会話のエントリ ≤ 2,000、DB 全体のソフト上限 256 MiB（超えたら `store_full` の固定文）。Rust 側でも同じ値を検査する（WebView を信用しない）                                                                            | 肥大と DoS の抑止                                                                                                                                                                    |
| D12 | 保存時の暗号化              | しない（OS ユーザーの権限に頼る）。DB にトークンや鍵は**入れない**。会話内容は平文で保存される、と `docs/desktop.md` に明記。「すべて削除」操作を用意（`secure_delete` + `VACUUM`）。エクスポートは 4a に無い                                                                                                                                                       | 仕様の禁止事項は「鍵の平文保存」。内容の暗号化は鍵管理（キーチェーン）が要り、未検証領域が増える。後続で検討                                                                         |
| D13 | Relay Desktop との共有      | `apps/relay-desktop` には**触らない**。接続状態の reducer、`parseLoopbackUrl`、アナウンサー、i18n 土台は必要最小限を**コピー**して Desktop 用に作る（重複は followups に記録）。Rust の `relay-link` だけはパス依存で共有                                                                                                                                           | 4a で Relay Desktop の回帰リスクを負わない。共有パッケージ化は後続                                                                                                                   |
| D14 | デザイントークン            | `packages/ui` は変更しない。Desktop 固有のトークンと台帳の部品は `apps/desktop/src/ui/` に置き、`Button`、`Banner`、`Dialog`、`Lamp`、`CordTerminalIcon` などは `@frapto/ui` から使う。Operator ink はモデルが書いた文字にだけ使う（テストで強制）                                                                                                                 | 2b の設計の原則を継承。見た目の関係は保ちつつ別物にする                                                                                                                              |
| D15 | E2E                         | 本物の `frapto-relay` バイナリ + `@frapto/relay-testkit` の偽上流（`startFakeUpstream`）で、SSE の途中切断、504、フォールバック、停止を再現。UI は web モードのビルド（`vite preview` を **:4174**、Relay Desktop の :4173 と別）。Relay が UI の Origin を許す設定は、Relay Desktop の e2e と同じ方法を踏襲（Go は変更しない）                                          | 仕様 §11。実 WebView は使えないので web モードで代替し、差分は UNVERIFIED に書く                                                                                                     |
| D16 | 命名                        | パッケージ名 `frapto-desktop`、Tauri identifier `dev.frapto.desktop`、製品名 `Frapto Desktop`、ワークスペース絞り込みは `pnpm --filter frapto-desktop`                                                                                                                                                                                                           | relay-desktop（非スコープ名）に合わせる                                                                                                                                              |
| D17 | コピー / クリップボード     | 4a に「コピー」ボタンは無い（権限を増やさない）。テキスト選択は標準動作                                                                                                                                                                                                                                                                                          | capability を最小に保つ                                                                                                                                                              |
| D18 | Markdown                    | 段落、見出しなし、箇条書き、フェンス付きコードブロック、インラインコードだけ。リンク、画像、HTML、表は**描画しない**（文字のまま）。コードの色分けは 4a-2                                                                                                                                                                                                         | モデル出力は文字だけ（2b の制約）。依存を増やさない                                                                                                                                  |
| D19 | テレメトリ / 自動更新       | 無し。ネットワークは Relay のループバックだけ                                                                                                                                                                                                                                                                                                                    | 仕様 §1.4                                                                                                                                                                            |
| D20 | Rust の依存ピン             | `Cargo.toml` は `=` 完全一致、`Cargo.lock` をコミット、`cargo check --locked` を `pnpm check:shell:desktop` にする。`rusqlite` の追加で増える推移的 crate は Task 6 で一覧化してレビューに出す                                                                                                                                                                    | 供給網の管理。`check:pins` は npm 用なので Rust は手動確認                                                                                                                           |
| D21 | プロバイダ設定              | 4a の Desktop は Relay にルートが 0 件なら「ルートがありません。Relay Desktop か `frapto-relay` で設定してください」のゲートを出すだけ（リンクは開かない。`opener` 権限なし）                                                                                                                                                                                   | 設定ウィザードは範囲外（D1）。権限を増やさない                                                                                                                                       |
| D22 | 入力中の Enter              | IME 変換中（`isComposing`、`compositionstart` 〜 `compositionend`）の Enter は送信しない。送信は Enter、改行は Shift+Enter。実 IME は UNVERIFIED                                                                                                                                                                                                                 | 日本語の誤送信防止                                                                                                                                                                   |

### アプローチの検討（会話の保存先）

| 案     | 内容                                                                                                   | 長所                                                                      | 短所                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A      | IndexedDB（WebView 内）                                                                                | 依存ゼロ、Tauri 不要                                                      | 仕様（SQLite）に反する。WebView プロファイル依存。Rust 側から検査できない         |
| B      | `tauri-plugin-sql`（WebView が SQL を発行）                                                            | 実装が最短                                                                | WebView に任意 SQL の権限。XSS が起きたら全会話が読み書きされる。上限検査も WebView |
| C      | sql.js（WASM）                                                                                         | Tauri 不要、SQLite                                                        | CSP に `wasm-unsafe-eval` が要る（厳格 CSP を崩す）。新しい依存                   |
| **D**  | **Rust crate `desktop-store`（rusqlite bundled）+ 狭い `store_*` コマンド + TS の `MemoryStore` 実装** | **仕様どおり。Rust 側で上限と形式を検査。`cargo test` 単体で検証できる**  | Rust コードが増える。TS と Rust の乖離リスク（契約ベクタ + 2 実装で緩和）         |

### 依存と実施順

```
T1 足場 ─┬─ T2 relay-client ブラウザ入口 ─ T3 ターン状態機械 ─ T4 ストリーム駆動
         ├─ T5 ConversationStore + MemoryStore + 契約ベクタ ─ T6 Rust desktop-store
         ├─ T7 Tauri シェル骨格 ─ T8 store コマンド + TauriStore ─┐
         │                      └ T9 relay コマンド + 接続層 ─────┤
         └─ T10 デザイン部品 ─ T11 i18n/アナウンサー ─ T12 ゲート画面
                               T13 会話一覧 ─ T14 台帳 ─ T15 入力欄 ─ T16 統合 ─ T17 E2E 基盤 ─ T18 E2E 配信 ─ T19 a11y/批評 ─ T20 文書
```

T2〜T4（ストリーム）、T5〜T6（保存）、T10〜T11（見た目の土台）は互いに独立で、T1 の後に並べられる。ただし**重い処理（Playwright、cargo）は同時に走らせない**（下の共通ルール）。

| タスク | 内容                                   | 見積もり |
| ------ | -------------------------------------- | -------- |
| T1     | 足場                                   | 2h       |
| T2     | relay-client ブラウザ入口              | 3h       |
| T3     | ターン状態機械                         | 2h       |
| T4     | ストリーム駆動                         | 3h       |
| T5     | ConversationStore + MemoryStore        | 2h       |
| T6     | Rust `desktop-store`                   | 3h       |
| T7     | Tauri シェル骨格                       | 3h       |
| T8     | store コマンド + TauriStore            | 2h       |
| T9     | relay コマンド + 接続層                | 3h       |
| T10    | デザイン部品（UI）                     | 3h       |
| T11    | i18n とアナウンサー                    | 2h       |
| T12    | ゲート画面（UI）                       | 2h       |
| T13    | 会話一覧（UI）                         | 2h       |
| T14    | 台帳（UI）                             | 3h       |
| T15    | 入力欄とルート選択（UI）               | 3h       |
| T16    | チャット画面の統合                     | 3h       |
| T17    | E2E 基盤と秘密情報の検査               | 3h       |
| T18    | E2E 配信シナリオ                       | 3h       |
| T19    | a11y、マトリクス、デザイン検査、批評   | 3h       |
| T20    | 文書、CI、followups                    | 2h       |
| 合計   |                                        | 約 52h   |

---

## Design plan（frontend-design スキルによる、拘束力のある設計）

**題材と用途。** Frapto Relay を通してモデルと話す、初心者向けのデスクトップのチャット画面。主な仕事は「質問して答えを読む」ことと、Frapto らしく**「どの経路で誰が答えたか」が分かる**こと。視覚言語は Relay Desktop（交換台）と親戚だが、別の道具に見せる。Relay Desktop が「配線ラック」なら、こちらは**通話台帳（call ledger）**: 交換手が通話を 1 行ずつ記録した台帳の紙面。

### トークン

| 名前                   | light     | dark      | 用途                                                                                                                       |
| ---------------------- | --------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| Logsheet（台帳の紙）   | `#F3F4EE` | `#171C1E` | 画面全体の地。パネルやカードは作らず、紙一枚                                                                               |
| Bakelite（インク）     | `#1D2326` | `#E3E8E5` | 利用者の文字、UI の文字、入力枠                                                                                            |
| Ruling（罫線）         | `#B7C2BC` | `#38433F` | 行間の罫と余白の線。装飾線なので文字には使わない                                                                           |
| Brass（真鍮）          | `#A67E37` | `#C29A4F` | 経路の刻印（stamp）の左の印と、フォーカスリング（コントラストは axe と DOM 計測で確認。不足なら Bakelite のリングに寄せる） |
| Operator ink（交換手） | `#5B4B8A` | `#B7ABE3` | **モデルが書いた文字にだけ**使う（テストで強制）                                                                           |
| Lamp（状態灯）         | 緑 `#2E956B` / 赤 `#B6422D` | 緑 `#4BA882` / 赤 `#D48172` | 状態。**色だけで伝えない**（形と語を必ず併記）                                                                             |

Relay Desktop とは Bakelite、Brass、Operator ink、Lamp、書体を共有する。違いは地（Enamel の冷たい灰緑ではなく、より明るい一枚紙の Logsheet）と、パネル / ストリップを使わないこと。

### 書体と形

- **Schibsted Grotesk**（UI と本文。同梱、OFL）と **Martian Mono**（時刻、回数、経路名、コードだけ）。新しい書体は足さない。
- 尺度は 12 / 14 / 16 / 20 / 28。台帳の本文は **16px、行間 1.7、1 行 68 文字（日本語は 34 字相当）以内**。見出し装飾、全大文字、ラベルの乱用、影、グラデーション、アバターは使わない。
- 角丸は 3px 以下。ボックスの影は無し。
- 配置は**すべて左揃え、1 本の段**。利用者と応答で左右に振り分けない。

### レイアウト（1280px）

```
┌────────────┬────────────────────────────────────────────────────────┐
│ 台帳       │ リリースノートの下書き                  経路  fast ▾   │
│ ────────   ├──────────┬─────────────────────────────────────────────┤
│ ▏リリース  │ あなた   │ 下の差分を 3 行で要約して。                 │
│   ノート   │ 10:42    │                                             │
│   今日     ├──────────┼─────────────────────────────────────────────┤
│ ▏正規表現  │   ║      │ 変更は 3 点です。(Operator ink、ストリーム) │
│   月曜     │ 応答     │ 1. 設定の読み込みを…                        │
│            │ 10:42    │                                             │
│ ＋ 新規    │   ║      │ ▏fast → openai/gpt-4o-mini  1 回  1.8 秒    │
│            │          │                                             │
│ ● Relay 接続├──────────┴─────────────────────────────────────────────┤
│            │ [ メッセージ…                          ] [ 送信  ⏎ ]    │
└────────────┴────────────────────────────────────────────────────────┘
```

- **左の索引**（幅 248px）: 罫線で区切った 1 行 1 会話。現在の会話は Brass の縦の印（▏）で示す（塗りつぶさない）。日付のグループ見出しは小さな文字（12px）で、大文字化しない。
- **台帳**: 各エントリは上に罫線 1 本。**左の余白列（幅 104px）**に、話者（あなた / 応答）、時刻（Mono）、そして**回線（cord）**を置く。本文は余白列の右に 1 本の段で並ぶ。
- **回線（cord）= この画面の印象に残る 1 点。** 余白列の縦線が、その通話の状態を形で表す。実線 `║` = 完了。流れる点線 `┆` = 受信中（点が下へ流れる）。途中で切れた線 `╎ ╳` = 部分（切断）。`？` 付きの破線 = 結果不明。各状態に語（「応答中」「完了」「切断」「結果不明」）を必ず併記する。送信の瞬間に線が上から引かれる 1 回だけの動き（200ms、`prefers-reduced-motion` では静止）。
- **経路の刻印（stamp）**: 応答の末尾に 1 行。`X-Frapto-Route` → `X-Frapto-Target`、試行回数、フォールバック理由（固定語に変換）。**箱にしない**（チップに見えるため）。左に Brass の短い縦の印、文字は Mono。
- **入力欄**: 下端の罫線の上。送信キーは Bakelite 地の角丸 3px。**ストリーム中は同じ位置が「切断」キー（■ の形）に変わる**（色でなく形と語で区別）。

### レイアウト（900px）

```
┌──────────────────────────────────────────────┐
│ ▾ 台帳（リリースノートの下書き）   経路 fast ▾│   索引は折りたたみ（開閉の見出し）
├──────────┬───────────────────────────────────┤
│ あなた   │ 下の差分を 3 行で要約して。       │
│ 応答     │ …                                 │
├──────────┴───────────────────────────────────┤
│ [ メッセージ…                  ] [ 送信 ⏎ ]  │
└──────────────────────────────────────────────┘
```

余白列は 88px に縮める。水平スクロールは出さない（900〜1600px）。

### ゲート画面（接続できないとき）

```
┌──────────────────────────────────────────────┐
│                                              │
│   ⌁╴ 回線がつながっていません                │   抜けたプラグの図（@frapto/ui の CordTerminalIcon）
│                                              │
│   Relay が見つかりません。                   │
│   同梱の Relay を起動しますか。              │
│                                              │
│   [ Relay を起動 ]   [ もう一度探す ]        │
│                                              │
└──────────────────────────────────────────────┘
```

### 原則

1. 吹き出しを使わない。誰の言葉かは、余白列の語、インクの色（あなた = Bakelite、モデル = Operator ink）、回線で示す。左右の振り分けも背景の塗り分けもしない。
2. 出どころが内容。どの経路のどの target が答えたか、何回試したかを、応答のたびに刻印で示す（ヘッダーの事実）。
3. 状態は形と語で示し、色は補助。
4. 大胆さは**回線 1 点**に使い、ほかは静かに保つ。影、グラデーション、アバター、入力中の点滅、カードは無し。
5. モデルが書いた文字は Operator ink、その文字は表示用サニタイズを必ず通す（制御文字、ANSI、bidi を除去、秘密をマスク）。
6. 日本語を前提に組む（`word-break: auto-phrase` が無い環境でも崩れない、行長を文字数で制限する）。

### 既定の型との照合（生成物の典型と比べた見直し）

**最初の案**（典型）: 左に会話カードのサイドバー、右寄せの紫の吹き出し（利用者）と灰色の吹き出し（応答）、丸いアバター、点滅するカーソル、「考え中…」の 3 つの点、グラデーションの送信ボタン。これは用途を問わず出てくる形で、Frapto の特徴（経路と出どころ）が何も語られていなかった。

**見直しで変えたこと**

- 吹き出しと左右の振り分けをやめ、**台帳の行 + 余白列**にした（利用者と応答は同じ左端から始まる。機械検査で固定する）。
- 会話カードを**罫線の索引**にし、現在の会話は塗りでなく Brass の印にした。
- 「考え中」の点と点滅カーソルをやめ、**回線が流れる**ことと経過秒（Mono）で待ちを示した（語も併記）。
- アバターを**経路の刻印**に置き換えた（見た目の飾りでなく事実を載せる）。
- 2 回目の見直し: 刻印を最初は「枠付きのタグ」にしたが、SaaS のチップに見えるので、**箱をやめて左の印 + Mono の 1 行**にした。
- 3 回目の見直し: エントリごとに縦横の罫を引くと表に見えるため、罫は**エントリ上端の横 1 本だけ**にし、縦線は回線だけにした。

**機械検査（`design-probe.spec.ts`、Task 19）**: `box-shadow` が `none` でない要素が 0、`linear-gradient` を含む背景が 0、`border-radius` が 6px を超える要素が 0、利用者エントリと応答エントリの本文の左端 x が等しい、両者の背景色が同じ（塗り分け無し）、応答本文の色が Operator ink で利用者本文の色が Bakelite、回線が 4 状態で異なる形（DOM の `data-shape`）を持つ。

---

## Global Constraints（全タスク共通。レビューで拒否する基準）

**秘密情報（Relay Desktop 2b の制約を継承する）**

- トークン（`relay.json` の値）は、URL、`localStorage`、`sessionStorage`、IndexedDB、Cookie、Tauri ストア、console、コマンドライン引数、ログ、エラーメッセージ、DOM、TanStack Query のキー、エラー境界に**出さない**。トークンは `Secret`（`@frapto/api-client`）に包み、`toString` / `toJSON` / `inspect` でマスクされる。DB（`desktop.db`）にもトークンを**入れない**。
- 鍵の値は入力から送信までの間だけ存在する（4a は鍵を扱わない。プロバイダ設定は範囲外）。
- ピア（Relay、上流プロバイダ）由来の文字列（エラー本文、メッセージ、ルート名、target 名、フォールバック理由）を**そのまま表示しない**。`type`（エラー種別）から固定の i18n 文を選ぶ。未知の種別は「予期しないエラー」。ルート名と target 名は D7 の形式検査を通したものだけを Mono で表示する。`i18n/peerText.test.ts` 相当の閉じたリストのテストを置く。
- モデルの出力は**信頼しない**。`@frapto/agent-core/browser` の `createDisplayStream`（制御文字、ANSI、bidi の除去、秘密のマスク）を必ず通し、**プレーンテキストとコードブロックだけ**で描画する。リンク、画像、HTML は描画しない（D18）。ツール呼び出しは 4a に無い。
- 自動承認は存在しない（4a には承認の概念自体が無い。Phase 4b でも `approve_always` の扱いは別計画で決める）。
- 504・408・502、ネットワーク断、`StreamInterrupted` は「**結果不明**」。自動再試行しない。401 は Desktop のチャット経路では再試行しない（`refresh` を渡さない）。`auth` として明示的に失敗にし、画面は再接続を案内する（レビュー I3 で確定）。停止は待ちを切るだけで、Relay 側の処理は続き得る（D9）。
- 会話の内容（利用者の入力、モデルの出力）は `console`、ログ、Tauri のログ、エラーメッセージ、例外のスタックに出さない。DB ファイルは Unix で 0600、ディレクトリは 0700。会話の状態を `localStorage` に置かない（置くのは `{lang, theme}` の設定だけ）。
- WebView に任意 SQL の手段を与えない。Tauri の capability は最小（`core:event:allow-listen` / `allow-unlisten` と、Desktop 自身のコマンド許可だけ。`fs`、`shell`、`http`、`opener`、`dialog`、`sql` は無し）。コマンド名と許可の一覧は `capabilities.test.ts` で固定する。
- 厳格な CSP を `csp.ts` に 1 箇所で定義し、`tauri.conf.json` と一致させる（`csp.test.ts`）。E2E は `securitypolicyviolation` が 1 件でもあれば失敗する。リモートのフォント、画像、スクリプトは禁止。

**上限とタイムアウト**

- relay-client の既定値（最初のバイト 300s、無通信 90s、合計 1,200s）を使い、勝手に伸ばさない。テストは注入した時計 / Scheduler で決定的にする（実時間を使わない）。
- D11 の保存上限を、TS と Rust の**両方**で検査する。応答の表示上限を超えたら打ち切って `partial` とする。

**表示と a11y**

- 状態は色だけで伝えない。フォーカスリング 2px。`prefers-reduced-motion` を尊重する。900〜1600px で水平スクロールが出ない。
- ja / en のキー集合は等しい。ハードコードされた UI 文字列を禁止（`i18n/coverage.test.ts`）。同梱フォントのみ（`check:notice`）。
- ライブリージョンは**アプリ全体で 1 つ**（`app/live/announcer.ts`、モジュール状態）。テストは `beforeEach` で `__setAnnouncerForTest(createAnnouncer(IMMEDIATE))` を使う。

**プロセス**

- テストファースト。失敗するテストを書き、失敗を確認してから実装する。各タスクに**変異確認**（実装を壊してテストが落ちることを確認）を含める。
- 新しい `.ts` / `.tsx` / `.mjs` は先頭に `// SPDX-License-Identifier: Apache-2.0`（CSS は `/* … */`）。
- 新しい npm 依存を足さない。必要になったら止めて報告する（ワークスペース参照を除く）。
- Go と `spec/` に差分を出さない: `git diff --stat 8313449 HEAD -- relay/ spec/` が空であること。
- Tauri シェルは本環境で**ビルドも実行もしていない**（UNVERIFIED、下に一覧）。`cargo check` は `pkg-config --exists webkit2gtk-4.1` が真のときだけ試みる。
- 重い処理（Playwright、`cargo`、`vite build`、`vitest` 全体）は**直列**で走らせる。`pnpm -r test` を Playwright と並行させない。既知の負荷依存フレーク（agent-core の `trust`、`display`、`manager.reconnect.process`）は単独で再実行して切り分ける。
- **E2E に固定の待ち（`waitForTimeout`、`setTimeout` による sleep）を置かない。** 待つときは `expect(locator)…`、`expect.poll`、イベント / 状態の出現、`releaseStalled()` のような明示的な合図を使う。Task 19 の走査テストで機械的に禁止する。
- SDD の作法: 検証は生の終了コード（`…; echo $?`）で確認する。rtk は lint / prettier の失敗を隠すことがある。`prettier --write` は変更したファイルだけに使い、ディレクトリ全体には使わない。`.superpowers/` は `git add` しない。push はしない。コミットは末尾に次の 2 行を付ける。
  `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` と `Claude-Session: https://claude.ai/code/session_01BisLbZE6xgiG18aGNThrn6`
- E2E は `/tmp` の外にあるチェックアウトから、`HOME` / `XDG_*` / `TMPDIR` も `/tmp` の外にして実行し、`FRAPTO_E2E_RELAY_BIN` を設定する。中断した Playwright は `/tmp/frapto-e2e-bin-*` と :4174 の `vite preview` を残すので、**自分が起動したものだけ**を止めて掃除する。`console.log` は rtk に隠されるので、結果は JSON をファイルに書いて読む。CSP は `addStyleTag` を止めるので、テストの中の見た目操作は `style.setProperty` を使う。

### 標準検証ルーチン（各タスクの Step 4 が「V」と書いたら、これを指す）

```bash
pnpm lint; echo $?                                  # eslint + prettier（終了コードを見る）
node_modules/.bin/prettier --check .; echo $?
pnpm -r typecheck
pnpm --filter <変更したパッケージ> test            # 変更したパッケージごとに vitest
pnpm check:pins; pnpm gen:check                     # どちらも差分なし
git diff --stat 8313449 HEAD -- relay/ spec/       # 空であること
```

Desktop のビルドを含むタスクは、さらに `pnpm --filter frapto-desktop build`、`pnpm check:notice:desktop`、`pnpm check:bundle:desktop`（Task 1 で追加）を実行する。Rust を変えたタスクは `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p desktop-store`（Task 6 以降）と、可能なら `pnpm check:shell:desktop`。

---

## Review Focus（レビュー担当が必ず見る点）

| #   | 観点                                                                                                                                                                       | 主なタスク   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| 1   | WebView のバンドルに `node:*`、`Buffer`、`process` が入っていない。`@frapto/relay-client` と `@frapto/agent-core` は `/browser` 入口だけを import（ESLint の `no-restricted-imports` と dist 走査） | T1, T2       |
| 2   | トークンが DOM、URL、ストレージ、console、エラー文、DB、コマンド引数に出ない（E2E の秘密走査が全画面で 0 件）                                                              | T9, T12, T17 |
| 3   | `store_*` コマンドが任意 SQL を許さず、Rust 側で上限と形式を検査している。DB は 0600、`secure_delete` ON                                                                   | T6, T8       |
| 4   | TS の `MemoryStore` と Rust の `desktop-store` が同じ契約ベクタを通っている（片方だけ通るベクタが無い）                                                                    | T5, T6       |
| 5   | 504 / ネットワーク断 / 途中切断が「結果不明」または「切断（部分）」になり、自動再試行も、文脈への混入も無い（D8、D9）                                                      | T3, T4, T18  |
| 6   | モデル出力がサニタイズ（制御文字、ANSI、bidi、秘密のマスク）を通り、リンク、画像、HTML を描画しない                                                                        | T4, T14      |
| 7   | ピアの文字列を固定文に置き換えている（エラー、フォールバック理由、ルート名）                                                                                               | T3, T14      |
| 8   | 起動時の `pending` 回復、クラッシュ後に「完了」と見えるエントリが無い                                                                                                      | T8, T16      |
| 9   | 停止キーの語と形が状態で変わる。停止は待ちを切るだけであることを利用者に伝える                                                                                             | T15, T18     |
| 10  | IME 変換中の Enter で送信されない                                                                                                                                          | T15          |
| 11  | CSP が `csp.ts` と `tauri.conf.json` で一致、capability が最小                                                                                                             | T7, T8       |
| 12  | デザイン: 吹き出し無し、回線 1 点、Operator ink はモデル文字のみ、機械検査が通る。批評がコミットに残っている                                                               | T10, T14, T19 |
| 13  | E2E に固定の待ちが無い。テストが決定的（注入した時計、明示的な合図）                                                                                                       | T17〜T19     |
| 14  | Go / `spec/` / `apps/relay-desktop` / `packages/ui` に差分が無い（`packages/relay-client` は T2 だけが変更を許される）                                                      | 全タスク     |

---

## 共通 UI 手順（UI タスク = T10、T12〜T15、T16 の画面部分）

1. `frontend-design:frontend-design` スキルを呼び、上の Design plan に従う。逸脱する場合は止まって理由を書く。
2. テストと実装を書いたら、`shoot(page, name, { themes, langs, widths })`（`e2e/support/shoot.ts`、Task 17 で作る）で撮る。最低限 **light / en / 1280**、**dark / ja / 1280**、**light / ja / 900**。
3. 撮った画像を Read で開き、批評する。コミット本文に次の見出しで**3 行以上**書く。

   ```
   批評: 見つけたこと: …
   批評: 直したこと: …
   批評: 残したこと: …
   ```

4. axe（`wcag2a`、`wcag2aa`、`wcag21aa`）を light / dark で実行し、違反 0。DOM の計測（行長、左端の x、余白列の幅、フォーカスリングの太さ、コントラスト）も取る。
5. 直して 2 に戻る。収束したらコミットする。

---

## ファイル構成

```
apps/desktop/
  package.json  index.html  vite.config.ts  vitest.config.ts  tsconfig.json  playwright.config.ts
  csp.ts  csp.test.ts
  e2e/ { global-setup.ts, support/{relay.ts,shoot.ts,measure.ts,audit.ts,secrets.ts,fixtures.ts}, tests/*.spec.ts }
  src/
    main.tsx  App.tsx
    app/ { connection/, live/announcer.ts, shell/Theme.tsx }
    chat/ { turn.ts, runTurn.ts, useChatTurn.ts, context.ts, errors.ts, stamp.ts }
    store/ { types.ts, validate.ts, memoryStore.ts, tauriStore.ts, contract.test.ts, vectors/store-vectors.json }
    features/ { gate/, index/, ledger/, composer/, chat/ }
    ui/ { tokens.css, Cord.tsx, Entry.tsx, Stamp.tsx, Key.tsx, Gallery.tsx }
    i18n/ { index.ts, en.json, ja.json, coverage.test.ts, peerText.test.ts, prefs.ts }
  src-tauri/
    Cargo.toml  Cargo.lock  tauri.conf.json  build.rs  capabilities/default.json
    src/lib.rs  src/main.rs  src/commands/{store.rs,relay.rs}
    desktop-store/ { Cargo.toml, src/{lib.rs,schema.rs,caps.rs}, tests/contract.rs }
packages/relay-client/src/ { browser.ts, bytes.ts, browser.test.ts }   (T2 のみ)
docs/desktop.md
```

---

## Tasks

### Task 1: 足場（apps/desktop、CSP、ビルド、走査）

**Files:**

- Create: `apps/desktop/{package.json,index.html,vite.config.ts,vitest.config.ts,tsconfig.json,csp.ts,csp.test.ts,src/main.tsx,src/App.tsx,scripts/check-dist.mjs,scripts/check-dist.test.mjs}`
- Modify: `.gitignore`（`apps/desktop/{dist,__shots__,test-results,playwright-report}`、`apps/desktop/src-tauri/{target,binaries,gen}` を relay-desktop と同様に追加）、ルート `package.json`（`check:notice:desktop`、`check:bundle:desktop`、`check:shell:desktop` を追加）、eslint 設定（`apps/desktop` を対象にし、`no-restricted-imports` で `@frapto/relay-client`（ルート）、`@frapto/agent-core`（ルート）、`node:*` を禁止）
- Test: `apps/desktop/csp.test.ts`、`apps/desktop/scripts/check-dist.test.mjs`

**Interfaces:**

- Produces: `export const csp: string`、`export const devCsp: string`（`csp.ts`）。`check-dist.mjs <dir>`: dist の JS に `node:`、`Buffer.`、`process.env` があれば終了コード 1。

- [ ] **Step 0:** `apps/relay-desktop/{package.json,csp.ts,vite.config.ts,vitest.config.ts,tsconfig.json}`、`scripts/check-notice.mjs`、`scripts/check-no-gallery.mjs`、ルートの eslint 設定を読み、`apps/*` が lint / typecheck の対象に自動で入ることを確認する。依存は relay-desktop のピン止めと**同じバージョン**をコピーする（新バージョンを選ばない）。
- [ ] **Step 1:** 失敗するテストを書く。`it('csp has no unsafe-inline, unsafe-eval, wasm-unsafe-eval or remote hosts')`、`it('dev csp only adds the vite websocket and nothing broader')`、`it('check-dist rejects a bundle containing node: imports')`、`it('check-dist accepts a clean bundle')`。
- [ ] **Step 2:** `pnpm --filter frapto-desktop test` が失敗することを確認する。
- [ ] **Step 3:** 実装する。CSP は relay-desktop と同じ方針（`default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'`）。`vite preview` のポートは **4174**。`vite.config.ts` は `assetsInlineLimit: 0`。`index.html` は最小の骨格。`App.tsx` は空のプレースホルダー（「Frapto Desktop」のテキストだけ。i18n は Task 11 で入れるので、この段階の文字列はテスト用の一時物として Task 11 で置換する、とコメントに書く）。
- [ ] **Step 4:** V を実行。変異確認: `csp.ts` に `'unsafe-inline'` を足すと `csp.test.ts` が落ちる。`check-dist` の走査語を消すと `check-dist.test.mjs` が落ちる。ビルド（`pnpm --filter frapto-desktop build`）して `node apps/desktop/scripts/check-dist.mjs apps/desktop/dist` が 0。
- [ ] **Step 5:** （UI 無し）`pnpm test:scripts` が通る。
- [ ] **Step 6:** コミット `feat(desktop): scaffold apps/desktop with strict csp and dist scan`

### Task 2: relay-client のブラウザ入口（`@frapto/relay-client/browser`）

**Files:**

- Create: `packages/relay-client/src/{bytes.ts,browser.ts,browser.test.ts}`
- Modify: `packages/relay-client/src/chat.ts`（`Buffer` を `bytes.ts` の関数へ、`proxyFreeFetch` の import を外し `createBackendCore` を切り出す）、`packages/relay-client/src/index.ts`（Node 入口は `createRelayBackend` を `proxyFreeFetch` 既定のラッパーにして従来どおり公開）、`packages/relay-client/package.json`（`exports` に `"./browser": "./src/browser.ts"`）
- Test: `packages/relay-client/src/{browser.test.ts,bytes.test.ts}`（既存のテストは**無修正で通る**こと）

**Interfaces:**

- Produces（`browser.ts`）: `createRelayBackend(initial: { baseUrl: string; token: Secret }, opts: RelayBackendOptions & { fetch: typeof fetch }): ChatBackend`（`fetch` 必須）。`ChatEvent`、`ChatRequest`、`RelayHttpError`、`RelayNetworkError`、`StreamInterrupted`、`safeText`、`carriesToken` の型と値を再エクスポート。`bytes.ts`: `byteLength(s: string): number`、`concatBytes(parts: Uint8Array[]): Uint8Array`。

- [ ] **Step 0:** `chat.ts` の `Buffer`（`Buffer.concat`、`Buffer.byteLength` の 3 箇所以上）と `proxyFreeFetch`、`RelayConnection` の型 import を `grep -n "Buffer\|node:\|proxyFreeFetch" packages/relay-client/src/chat.ts packages/relay-client/src/{sse,errors}.ts` で洗い出す。`RelayConnection` は `import type` のみなので `discovery.ts`（`node:fs`）を取り込まないが、`browser.ts` の依存は**型だけ**であることをテストで確認する。
- [ ] **Step 1:** 失敗するテストを書く。`it('browser entry graph imports no node: module and no discovery/directFetch/media')`（`browser.ts` から相対 import を辿って、各ファイルの import 文に `node:` が無いことを走査。agent-core の `browser.test.ts` と同じ作り）、`it('browser entry source does not reference Buffer or process')`、`it('byteLength counts utf-8 bytes of multibyte text')`、`it('concatBytes joins parts in order')`、`it('browser createRelayBackend requires an injected fetch')`（型テストと実行時検査）、`it('browser backend streams text events from a scripted SSE body')`、`it('browser backend maps a mid-stream cut to StreamInterrupted with partialText')`。
- [ ] **Step 2:** 失敗を確認する（`pnpm --filter @frapto/relay-client test`）。
- [ ] **Step 3:** 実装する。`Buffer.byteLength(x)` は `new TextEncoder().encode(x).byteLength`（大きな入力で確保が増えるので、32 MiB 検査は文字数の上限で先に弾く）。`createBackendCore` に全ロジックを移し、Node 入口のラッパーが `fetch ?? proxyFreeFetch` を渡す。挙動は変えない。
- [ ] **Step 4:** V。さらに `pnpm --filter @frapto/relay-client test` の**既存テスト全通過**と `pnpm --filter @frapto/agent-core test`（relay-client に依存するため。既知フレークは単独で再実行）。変異確認: `chat.ts` に `Buffer` を 1 箇所戻すと `browser.test.ts` が落ちる。`browser.ts` に `import './directFetch'` を足すと落ちる。
- [ ] **Step 5:** （UI 無し）`pnpm --filter frapto-desktop build` 後に `check-dist` が 0（このタスクでは Desktop が relay-client を import していないので、Task 4 で再確認する）。
- [ ] **Step 6:** コミット `feat(relay-client): add browser-safe entry for streaming chat`

### Task 3: ターン状態機械（純粋関数）とエラー・刻印の写像

**Files:**

- Create: `apps/desktop/src/chat/{turn.ts,errors.ts,stamp.ts,turn.test.ts,errors.test.ts,stamp.test.ts}`

**Interfaces:**

- Produces:
  ```ts
  export type TurnStatus = 'idle' | 'waiting' | 'streaming' | 'complete' | 'partial' | 'stopped' | 'unknown' | 'failed';
  export interface TurnState { status: TurnStatus; text: string; stamp?: Stamp; errorCode?: ErrorCode; truncated: boolean }
  export type TurnAction =
    | { type: 'send' } | { type: 'meta'; stamp: Stamp } | { type: 'text'; chunk: string }
    | { type: 'done'; finishReason: string; partial: boolean } | { type: 'stop' }
    | { type: 'error'; error: unknown } | { type: 'cap' };
  export function turnReducer(s: TurnState, a: TurnAction): TurnState;
  export type ErrorCode = 'auth' | 'no_route' | 'rate_limited' | 'too_large' | 'upstream' | 'unavailable' | 'interrupted' | 'timeout' | 'unexpected';
  export function errorCodeOf(e: unknown): { code: ErrorCode; outcomeUnknown: boolean };
  export interface Stamp { route?: string; target?: string; attempts?: number; fallbackReason?: FallbackReason; requestId?: string }
  export type FallbackReason = 'rate_limited' | 'timeout' | 'upstream_error' | 'unavailable' | 'other';
  export function parseStamp(meta: unknown): Stamp;   // D7 の形式検査、未知の理由は 'other'
  ```

- [ ] **Step 0:** `packages/relay-client/src/chat.ts` の `ChatEvent`（`meta` の中身、`done` の `partial` / `error`）と `errors.ts`、仕様 §5.6 のエラー種別を読み、`errorCodeOf` の写像表をテスト名に写す。
- [ ] **Step 1:** 失敗するテストを書く。`it('send moves idle to waiting and clears text')`、`it('first text moves waiting to streaming')`、`it('done with partial true becomes partial and keeps the text')`、`it('stop during streaming becomes stopped and keeps the text')`、`it('RelayHttpError 504 is unknown outcome and status unknown')`、`it('RelayNetworkError is unknown outcome')`、`it('StreamInterrupted keeps partialText and becomes partial with interrupted')`、`it('AbortError from the caller maps to stopped not failed')`、`it('401 maps to auth')`、`it('an unrecognised error type maps to unexpected and never carries the message')`、`it('error text from the peer is never copied into state')`、`it('cap action truncates and marks partial with truncated true')`、`it('parseStamp rejects a route name that fails the name pattern')`、`it('parseStamp maps an unknown fallback reason to other')`、`it('parseStamp clamps attempts to 1..9')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。状態に `Error` オブジェクトやメッセージを**保持しない**（コードだけ）。純粋関数で、時計も乱数も使わない。
- [ ] **Step 4:** V（`pnpm --filter frapto-desktop test`）。変異確認: 504 を `failed` に変える、`error.message` を state に入れる、の 2 つでテストが落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): turn state machine with fixed error codes`

### Task 4: ストリーム駆動（表示サニタイズ、上限、停止）

**Files:**

- Create: `apps/desktop/src/chat/{runTurn.ts,useChatTurn.ts,context.ts,runTurn.test.ts,context.test.ts,useChatTurn.test.tsx}`
- Modify: `apps/desktop/package.json`（`@frapto/relay-client`、`@frapto/agent-core`、`@frapto/api-client` のワークスペース参照）

**Interfaces:**

- Consumes: `createRelayBackend`（`@frapto/relay-client/browser`）、`createDisplayStream`、`createRedactor`（`@frapto/agent-core/browser`）、Task 3 の `turnReducer`。
- Produces:
  ```ts
  export interface RunTurnDeps { backend: ChatBackend; display: () => DisplayStream; now: () => number; scheduleFlush: (f: () => void) => () => void }
  export function runTurn(req: ChatRequest, signal: AbortSignal, deps: RunTurnDeps, emit: (a: TurnAction) => void): Promise<void>;
  export const MAX_ANSWER_BYTES: 262144;
  // context.ts
  export const MAX_CONTEXT_CHARS: 48000;
  export function buildContext(pairs: Exchange[], next: string): { messages: ChatMessage[]; droppedOlder: boolean };
  ```

- [ ] **Step 0:** `createDisplayStream` の契約（`packages/agent-core/src/display*.ts`）と `ChatEvent` を読む。`runTurn` は**イベントを emit するだけ**で状態を持たない（状態は reducer）。
- [ ] **Step 1:** 失敗するテストを書く。`it('text events go through the display stream before they reach the reducer')`、`it('an ANSI escape and a bidi override in model text never reach state')`、`it('a string equal to the token is masked in streamed text, even when split across two chunks')`、`it('answers longer than MAX_ANSWER_BYTES are cut and marked truncated')`、`it('stop aborts the backend call and emits stop without an error')`、`it('a 504 emits an unknown-outcome error and does not retry')`（バックエンドの呼び出し回数が 1）、`it('StreamInterrupted emits the partial text then the error')`、`it('no console output is produced by any path')`（`console.*` をスパイし全経路で 0）、`it('buildContext sends only complete exchanges')`、`it('buildContext drops oldest exchanges first above the limit and reports droppedOlder')`、`it('buildContext never includes the user line of an exchange whose answer is not complete')`、`it('useChatTurn unmounting mid-stream aborts the call')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。`scheduleFlush` は注入（本番は `requestAnimationFrame`、テストは同期）。テキストは数十 ms 単位でまとめて reducer へ（描画回数の削減）。`useChatTurn` はアンマウントと会話切替で `abort()`。
- [ ] **Step 4:** V ＋ `pnpm --filter frapto-desktop build && node apps/desktop/scripts/check-dist.mjs apps/desktop/dist`（relay-client を取り込んだ状態で `node:` が 0）。変異確認: 表示サニタイズを外す、再試行を足す、`MAX_ANSWER_BYTES` 検査を消す、でそれぞれ落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): streaming turn driver with sanitized display and caps`

### Task 5: ConversationStore の契約、MemoryStore、契約ベクタ

**Files:**

- Create: `apps/desktop/src/store/{types.ts,validate.ts,memoryStore.ts,contract.test.ts,validate.test.ts,vectors/store-vectors.json}`

**Interfaces:**

- Produces:
  ```ts
  export type EntryStatus = 'pending' | 'complete' | 'partial' | 'stopped' | 'unknown' | 'failed';
  export interface Conversation { id: string; title: string; route: string; createdAt: number; updatedAt: number }
  export interface Entry { id: string; conversationId: string; seq: number; role: 'user' | 'answer'; text: string; status: EntryStatus; stamp?: Stamp; createdAt: number }
  export interface ConversationStore {
    list(): Promise<Conversation[]>;                                   // updatedAt 降順
    create(c: { id: string; title: string; route: string }, now: number): Promise<Conversation>;
    rename(id: string, title: string, now: number): Promise<void>;
    setRoute(id: string, route: string, now: number): Promise<void>;
    remove(id: string): Promise<void>;
    removeAll(): Promise<void>;
    entries(conversationId: string): Promise<Entry[]>;                 // seq 昇順
    append(e: Omit<Entry, 'seq'>, now: number): Promise<Entry>;
    finish(id: string, patch: { text: string; status: EntryStatus; stamp?: Stamp }, now: number): Promise<void>;
    recoverPending(now: number): Promise<number>;                      // pending → unknown、件数を返す
  }
  export type StoreErrorCode = 'invalid' | 'too_large' | 'limit' | 'not_found' | 'store_full' | 'io';
  export class StoreError extends Error { code: StoreErrorCode }      // message は固定文（内容を含めない）
  export const LIMITS: { inputChars: 32000; answerBytes: 262144; titleChars: 120; conversations: 1000; entriesPerConversation: 2000 };
  ```
  契約ベクタ `vectors/store-vectors.json`: `[{ name, steps: [{op, args}], expect }]` の JSON。TS と Rust の両方が読む。

- [ ] **Step 0:** 仕様 §8.1、本計画 D10、D11 を確認する。`validate.ts` は「ID は UUID 形式（`^[0-9a-f-]{36}$`）、タイトルは制御文字を含まない、状態は列挙」を検査する。
- [ ] **Step 1:** 失敗するテストを書く。契約ベクタを回す `it.each(vectors)('store contract: %s')`（ベクタ名: `create-and-list-orders-by-updated`、`append-assigns-increasing-seq`、`finish-updates-text-status-and-stamp`、`finish-on-missing-id-is-not-found`、`remove-deletes-entries-too`、`remove-all-clears-everything`、`recover-pending-marks-unknown-and-counts`、`input-over-limit-rejected`、`answer-over-limit-rejected`、`title-with-control-chars-rejected`、`too-many-conversations-rejected`、`too-many-entries-rejected`、`rename-trims-and-caps-title`）。加えて `it('StoreError messages never contain entry text')`、`it('memory store returns copies so callers cannot mutate stored entries')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。`MemoryStore` は Map のみ。localStorage / IndexedDB を使わない。
- [ ] **Step 4:** V。変異確認: 上限検査を外す、`seq` を固定にする、`remove` でエントリを残す、でベクタが落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): conversation store contract with memory store and shared vectors`

### Task 6: Rust crate `desktop-store`

**Files:**

- Create: `apps/desktop/src-tauri/Cargo.toml`（ワークスペースのルートのみ。`members = ["desktop-store"]` とし、Task 7 でアプリ本体を足す）、`apps/desktop/src-tauri/desktop-store/{Cargo.toml,src/lib.rs,src/schema.rs,src/caps.rs,tests/contract.rs}`
- Test: `tests/contract.rs`（`../../src/store/vectors/store-vectors.json` を読む）、`src/*` のユニットテスト

**Interfaces:**

- Produces: `pub struct Store`（`Store::open(path: &Path) -> Result<Store, StoreError>`）。TS の `ConversationStore` と同じ操作を同名で持つ。`pub enum StoreError { Invalid, TooLarge, Limit, NotFound, StoreFull, Io }`（`Display` は固定文。内容を含めない）。依存: `rusqlite = { version = "=0.43.0", features = ["bundled"] }`、`serde =1.0.230`、`serde_json =1.0.157`（relay-link と同じピン）。

- [ ] **Step 0:** 本環境で `cargo test` が通ることを確認する（`which cargo gcc`、bundled SQLite のビルドに gcc が要る。計画時の確認では `rusqlite =0.43.0` の bundled で in-memory テストが通った）。通らなければ止めて報告する。`~/.cargo/registry` に無い crate は crates.io から取得される（ネットワークが要る）。
- [ ] **Step 1:** 失敗するテストを書く。`contract.rs` がベクタを全件回す。加えて `it('opens a fresh database with the current schema version')`、`it('migrates from version 0 to current without losing rows')`（旧スキーマの DB を作って開く）、`it('refuses a database with a newer schema version')`、`it('creates the file with mode 0600 and its directory 0700')`（`cfg(unix)`）、`it('enables foreign keys, wal and secure_delete')`、`it('delete removes entries in the same transaction')`、`it('a failed append leaves no partial row')`、`it('all queries are parameterised')`（ソースに `format!` で SQL を組み立てていないことを走査するテスト）、`it('error display never contains entry text')`、`it('store_full is returned above the soft size cap')`。
- [ ] **Step 2:** 失敗を確認する（`cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p desktop-store`。初回は `Cargo.lock` の生成に `--locked` なしが要る。生成して**コミットする**）。
- [ ] **Step 3:** 実装する。スキーマはバージョン付き（`PRAGMA user_version`）。全更新はトランザクション。`finish` は `pending` のエントリだけ更新可能にする（完了済みを書き換えさせない）。上限は TS と同じ値（D11）。
- [ ] **Step 4:** `cargo test` 全通過。V のうち TS 側（`contract.test.ts` も通ること）。変異確認: 上限検査を外す、`secure_delete` を外す、`chmod` を外す、でテストが落ちる。推移的 crate の一覧（`cargo tree --locked -p desktop-store --depth 1` と `Cargo.lock` の差分）をコミット本文に書く。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): sqlite conversation store crate with shared contract vectors`

### Task 7: Tauri シェル骨格（CSP 一致、capability、sidecar 準備）

**Files:**

- Create: `apps/desktop/src-tauri/{tauri.conf.json,build.rs,src/main.rs,src/lib.rs,capabilities/default.json,capabilities.test.mjs}`、`apps/desktop/scripts/prepare-sidecar.mjs`（relay-desktop のものと同じ方針）
- Modify: `apps/desktop/src-tauri/Cargo.toml`（メンバーにアプリ本体を追加。`tauri =2.13.1`、`tauri-plugin-shell =2.6.0`、`tauri-build =2.8.1`、`relay-link = { path = "../../relay-desktop/src-tauri/relay-link" }`、`desktop-store = { path = "desktop-store" }`）、`apps/desktop/package.json`（`tauri` スクリプト、`@tauri-apps/cli` は relay-desktop と同じピン）
- Test: `apps/desktop/src-tauri/capabilities.test.mjs`（`node --test`、ルートの `test:scripts` に含める）、`apps/desktop/csp.test.ts`（`tauri.conf.json` と一致）

**Interfaces:**

- Produces: `tauri.conf.json`（identifier `dev.frapto.desktop`、`externalBin: ["binaries/frapto-relay"]`、`csp` は `csp.ts` と**完全一致**、`assetProtocol` 無効、`withGlobalTauri` false）。`capabilities/default.json`: `core:event:allow-listen` / `allow-unlisten` とコマンド許可のみ。

- [ ] **Step 0:** `apps/relay-desktop/src-tauri/{tauri.conf.json,capabilities/default.json,build.rs,src/lib.rs}` と `scripts/prepare-sidecar.mjs` を読む。`relay-link` が別ワークスペースのメンバーでも**パス依存にできる**ことを `cargo metadata` で確認する（`workspace = true` の継承は使っていないのでできる見込み。できなければ止めて、コピー + 乖離テストに切り替える案を報告）。
- [ ] **Step 1:** 失敗するテストを書く。`it('tauri.conf.json csp equals csp.ts')`、`it('capability lists exactly the allowed permissions')`（`core:event:allow-listen`、`core:event:allow-unlisten`、Desktop 自身のコマンド許可。`fs`、`shell`、`http`、`opener`、`dialog`、`sql` を含まない）、`it('every command in lib.rs has a permission entry and every permission has a command')`、`it('sidecar name matches externalBin')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する（コマンド本体は Task 8 と 9。ここでは空のハンドラーで、`tauri::Builder` の骨格だけ）。`pnpm check:shell:desktop` は `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml`。
- [ ] **Step 4:** `node --test apps/desktop/src-tauri/capabilities.test.mjs`、`pnpm test:scripts`、V。**`pkg-config --exists webkit2gtk-4.1; echo $?` が 0 のときだけ** `node apps/desktop/scripts/prepare-sidecar.mjs` して `pnpm check:shell:desktop` を試みる。0 でなければ「cargo check: UNVERIFIED（WebKitGTK 開発パッケージが無い）」とコミット本文に書く（`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf` が要る）。変異確認: capability に `shell:allow-execute` を足すとテストが落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): tauri shell skeleton with minimal capabilities`

### Task 8: `store_*` コマンドと TauriStore

**Files:**

- Create: `apps/desktop/src-tauri/src/commands/store.rs`、`apps/desktop/src/store/tauriStore.ts`、`apps/desktop/src/store/tauriStore.test.ts`
- Modify: `apps/desktop/src-tauri/src/lib.rs`（コマンド登録、DB のパスは `app_data_dir()/data/desktop.db`、起動時に `recover_pending`）、`capabilities/default.json` と permissions（`allow-store-*`）

**Interfaces:**

- Produces: コマンド `store_list`、`store_create`、`store_rename`、`store_set_route`、`store_remove`、`store_remove_all`、`store_entries`、`store_append`、`store_finish`、`store_recover_pending`。引数は構造体（JSON）で、Rust 側で検査してから `desktop-store` を呼ぶ。`createTauriStore(invoke: (cmd: string, args: unknown) => Promise<unknown>): ConversationStore`。

- [ ] **Step 0:** Task 6 の公開関数、Task 7 の capability テストを確認する。
- [ ] **Step 1:** 失敗するテストを書く。`tauriStore.test.ts`: `it('each store method invokes exactly its command with the documented argument names')`、`it('an invoke rejection becomes a StoreError with a fixed message and no payload text')`、`it('no method passes raw sql or a file path')`、`it('the contract vectors pass against a fake invoke backed by MemoryStore semantics')`（コマンド層の引数の写像を検証）。Rust: `it('commands reject an oversized input before touching the database')`（コマンド関数をユニットテスト可能に分離）。`capabilities.test.mjs` は新しいコマンド名で更新され、**コマンド ↔ 許可の 1 対 1**が保たれること。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。コマンドのエラーは `StoreError` の固定コードだけを文字列で返す（DB のパス、SQL、内容を含めない）。DB を開けないときは、アプリを落とさずゲート画面（Task 12）に `store_unavailable` を伝える（`store_status` 相当の戻り値）。
- [ ] **Step 4:** V ＋ `cargo test`（desktop-store と、ワークスペースのユニットテスト）、可能なら `pnpm check:shell:desktop`（Task 7 の条件）。変異確認: コマンドの検査を外すと Rust のテストが落ちる、許可を 1 つ消すと `capabilities.test.mjs` が落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): store commands and tauri store adapter`

### Task 9: relay コマンドと接続層

**Files:**

- Create: `apps/desktop/src-tauri/src/commands/relay.rs`、`apps/desktop/src/app/connection/{state.ts,tauriSource.ts,manualSource.ts,ConnectionProvider.tsx,useConnectionState.ts}` と各 `*.test.ts(x)`
- Modify: `lib.rs`、capability、`capabilities.test.mjs`

**Interfaces:**

- Produces（Rust）: `relay_connection() -> {base_url, token, mode:'attached'|'owned'}`（発見のみ、起動しない）、`relay_start() -> 同上`（sidecar を起動し、`wait_for_relay`、`owned` で返す）、`relay_quit()`。エラーは固定コード（`not_found`、`auth`、`start_failed`、`timeout`）。
- Produces（TS）: `ConnState`（relay-desktop と同形: `discovering | relay_missing | auth_failed | online | lost`）、`ConnectionSource { read(): Promise<ConnectionInfo>; start?(): Promise<ConnectionInfo> }`、`<ConnectionProvider source>`、`useConnection()`。`manualSource` は `VITE_WEB_MODE==='1'` のときだけ組み込む。

- [ ] **Step 0:** `apps/relay-desktop/src/app/connection/*` と `src-tauri/src/lib.rs` の起動 / 終了まわり（sidecar 起動、`owned`、quit）を読み、**コピーして Desktop 用に最小化**する（D13、共有化しない）。`relay-link` の `connection_from_env`、`read_discovery`、`decide_attach`、`check_health`、`wait_for_relay`、`validate_loopback`、`is_owned` の使い方を確認する。
- [ ] **Step 1:** 失敗するテストを書く。TS: `it('tauriSource maps a missing relay to relay_missing')`、`it('tauriSource never puts the command error text into state')`、`it('the token is wrapped in Secret and masked by String(), JSON.stringify and util.inspect')`、`it('manualSource accepts only loopback urls')`（`parseLoopbackUrl`）、`it('manualSource is absent from the production bundle')`（`VITE_WEB_MODE` 未設定でビルドしたとき、`check-dist` の検査語に manual 用の印が無い）、`it('reducer goes online to lost to online on stream status')`（relay-desktop と同じ挙動）。Rust: `it('relay_connection never spawns a process')`、`it('relay_start refuses a non-loopback base url from discovery')`、`it('owned relay is stopped on quit and an attached one is left running')`（`relay-link` の判定をコマンド層でテスト可能に分離）。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。トークンはコマンドの戻り値としてのみ WebView に渡り、`Secret` に入れてメモリだけに置く。WebView 側でトークンをログ、URL、ストレージに出さない。
- [ ] **Step 4:** V ＋ `cargo test`。変異確認: トークンを state に生で入れる、`relay_connection` に spawn を足す、でテストが落ちる。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `feat(desktop): relay attach and start commands with connection layer`

### Task 10: デザイン部品（回線、エントリ、刻印、キー）— **UI タスク**

**Files:**

- Create: `apps/desktop/src/ui/{tokens.css,Cord.tsx,Entry.tsx,Stamp.tsx,Key.tsx,Gallery.tsx}` と各 `*.test.tsx`
- Modify: `apps/desktop/src/main.tsx`（`VITE_GALLERY=1` のときだけギャラリーのルートを入れる）

**Interfaces:**

- Produces:
  ```ts
  export type CordShape = 'solid' | 'flowing' | 'cut' | 'unknown';   // DOM: data-shape
  export function Cord(p: { state: TurnStatus | EntryStatus; label: string }): JSX.Element;   // 語は必ず label で併記
  export function Entry(p: { role: 'user' | 'answer'; time: string; cord?: ReactNode; children: ReactNode }): JSX.Element;
  export function Stamp(p: { stamp: Stamp; elapsedMs?: number }): JSX.Element;
  export function Key(p: { kind: 'send' | 'disconnect'; disabled?: boolean; onPress: () => void; label: string }): JSX.Element;
  ```

- [ ] **Step 0:** `packages/ui/src/tokens.css` と `Button`、`Lamp` を読む。Design plan のトークンを `tokens.css` に **CSS 変数として**定義する（`--logsheet`、`--bakelite`、`--ruling`、`--brass`、`--operator`、`--lamp-ok`、`--lamp-bad`。dark は `[data-theme=dark]`）。`frontend-design` スキルを呼ぶ。
- [ ] **Step 1:** 失敗するテストを書く。`it('Cord exposes a distinct data-shape for each of the four states')`、`it('Cord always renders its label text')`、`it('Cord animation is off under prefers-reduced-motion')`（`matchMedia` のスタブ）、`it('Entry puts the answer text in operator ink and the user text in bakelite')`、`it('Entry gives user and answer the same left edge class')`、`it('Stamp renders route, target, attempts and a fixed fallback phrase')`、`it('Stamp renders a fallback reason key, never raw text')`、`it('Stamp has no box: no border on all four sides and no background')`、`it('Key switches label and glyph between send and disconnect')`、`it('Key disconnect has an accessible name that says it stops waiting only')`、`it('no component uses box-shadow, gradient or border-radius above 6px')`（CSS 文字列の走査）。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。Tailwind は使ってよいが、トークンは CSS 変数を通す。回線は SVG（`stroke-dasharray` の流れ）。**動きは送信時の 1 回と「受信中」の流れだけ**。
- [ ] **Step 4:** V。変異確認: Operator ink を利用者の文字に使うとテストが落ちる、`Stamp` に枠を付けると落ちる。
- [ ] **Step 5:** ギャラリー（`VITE_GALLERY=1`）を撮り、共通 UI 手順 2〜5 を行う。**批評を 3 行以上**。`pnpm check:bundle:desktop`（ギャラリーが本番ビルドに入っていないこと）。
- [ ] **Step 6:** コミット `feat(desktop): ledger design primitives (cord, entry, stamp, key)`（本文に批評）

### Task 11: i18n、アナウンサー、テーマ

**Files:**

- Create: `apps/desktop/src/i18n/{index.ts,en.json,ja.json,prefs.ts,coverage.test.ts,peerText.test.ts}`、`apps/desktop/src/app/live/{announcer.ts,announcer.test.ts}`、`apps/desktop/src/app/shell/Theme.tsx`
- Modify: `apps/desktop/src/App.tsx`（Task 1 のプレースホルダー文字列を i18n に置換）

**Interfaces:**

- Produces: `t(key)`（フラットなキー、`keySeparator:false`）、`useAnnounce()`、`announce(topic, message)`、`__setAnnouncerForTest`、`createAnnouncer(timing)`、`IMMEDIATE`、`PRODUCTION_TIMING`（relay-desktop と同形）。`prefs.ts`: `localStorage['frapto.ui'] = { lang, theme }` のみ。

- [ ] **Step 0:** `apps/relay-desktop/src/i18n/*` と `src/app/live/announcer.ts` を読み、**コピー**して最小化する（D13）。エラー種別の固定文（`error.auth`、`error.no_route`、`error.rate_limited`、`error.too_large`、`error.upstream`、`error.unavailable`、`error.interrupted`、`error.timeout`、`error.unexpected`、`error.unknown_outcome`、`error.store_full` など）と、刻印のフォールバック理由語（`fallback.rate_limited` …）を定義する。
- [ ] **Step 1:** 失敗するテストを書く。`it('ja and en have the same key set')`、`it('no hardcoded user-facing string in src/features and src/ui')`（JSX の文字列リテラル走査。除外リストは閉じる）、`it('peer text list is closed: no component renders error.message, response text or header values outside the allowed modules')`、`it('stored preferences contain only lang and theme')`、`it('announcer uses one live region for the whole app')`、`it('announcer coalesces bursts by topic')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。言語は端末の言語から決め、既定は ja（relay-desktop と同じ挙動）。
- [ ] **Step 4:** V。変異確認: en にだけキーを足す、JSX にリテラルを書く、でテストが落ちる。
- [ ] **Step 5:** （UI 無し。画面は Task 12 以降）
- [ ] **Step 6:** コミット `feat(desktop): i18n, single live region and theme`

### Task 12: ゲート画面（未接続、Relay 起動、認証失敗、ルート無し）— **UI タスク**

**Files:**

- Create: `apps/desktop/src/features/gate/{GateFrame.tsx,RelayMissing.tsx,AuthFailed.tsx,NoRoutes.tsx,StoreUnavailable.tsx,Connect.tsx}` と各 `*.test.tsx`（web モード用の手入力フォームは `Connect.tsx` に置き、`VITE_WEB_MODE` でだけ出す）

**Interfaces:**

- Consumes: `useConnection()`（Task 9）、`Cord`、`Key`（Task 10）。
- Produces: `<Gate />`（接続状態に応じて、ゲートまたは `children`（チャット画面）を出す）。ボタンは「Relay を起動」（`relay_start`）と「もう一度探す」のみ。

- [ ] **Step 0:** `apps/relay-desktop/src/features/connect/*` を読み、文言と構成を参考にしつつ、Design plan のゲート画面に従う。
- [ ] **Step 1:** 失敗するテストを書く。`it('relay_missing shows the start and retry actions and starts nothing by itself')`、`it('the start button calls source.start exactly once and disables itself while waiting')`、`it('auth_failed never shows the token or the response text')`、`it('no_routes explains where to add a route and opens no link')`、`it('store_unavailable keeps the screen usable with a fixed message')`、`it('gate announces state changes through the single live region')`、`it('manual connect form is present only in web mode')`、`it('the manual form clears the token field after connecting')`、`it('typing the token never changes the url or storage')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。Design plan のゲート画面のとおり（抜けたプラグの図、左揃え、短い文）。
- [ ] **Step 4:** V。変異確認: `relay_missing` の表示時に `start` を自動で呼ぶとテストが落ちる。
- [ ] **Step 5:** ギャラリーまたは E2E 前の簡易ページで撮影し、共通 UI 手順 2〜5。批評 3 行以上。
- [ ] **Step 6:** コミット `feat(desktop): connection gates with explicit relay start`

### Task 13: 会話一覧（索引）— **UI タスク**

**Files:**

- Create: `apps/desktop/src/features/index/{ConversationIndex.tsx,useConversations.ts,groupByDay.ts}` と各テスト

**Interfaces:**

- Consumes: `ConversationStore`（Task 5）。
- Produces: `<ConversationIndex store now selectedId onSelect />`。機能: 一覧、新規、名前変更（インライン）、削除（確認つき）、「すべて削除」（確認つき、`Dialog`）、タイトルの絞り込み検索（画面内のフィルタのみ）。

- [ ] **Step 0:** Design plan の索引（罫線、Brass の印、日付グループ）を確認する。日付のグループ化は注入した `now` とタイムゾーン固定のテストで決定的にする。
- [ ] **Step 1:** 失敗するテストを書く。`it('groups conversations into today, yesterday and older by the injected clock')`、`it('current conversation is marked by a brass tick and aria-current, not only a fill')`、`it('new conversation creates one with the default route and selects it')`、`it('rename is inline, Enter commits and Escape cancels')`、`it('delete asks for confirmation and names the conversation')`、`it('delete all asks for a typed-free confirmation and calls removeAll once')`、`it('filter narrows the list without calling the store')`、`it('a store error shows a fixed message and keeps the list')`、`it('titles from the store are rendered as text, never as html')`、`it('arrow keys move between conversations and Enter opens')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。900px 以下では折りたたみの見出し（`aria-expanded`）にする。
- [ ] **Step 4:** V。変異確認: 削除の確認を外すとテストが落ちる。
- [ ] **Step 5:** 撮影と批評（共通 UI 手順）。
- [ ] **Step 6:** コミット `feat(desktop): conversation index`

### Task 14: 台帳（トランスクリプト）— **UI タスク**

**Files:**

- Create: `apps/desktop/src/features/ledger/{Ledger.tsx,AnswerText.tsx,miniMarkdown.ts,Elapsed.tsx}` と各テスト

**Interfaces:**

- Consumes: `Entry`、`Cord`、`Stamp`（Task 10）、`Entry[]`、`TurnState`。
- Produces: `<Ledger entries live={TurnState | undefined} now />`、`parseMini(text): Block[]`（段落、箇条書き、フェンス付きコード、インラインコードのみ）。

- [ ] **Step 0:** D18 と Design plan の台帳を確認する。**`dangerouslySetInnerHTML` を使わない**（ESLint で禁止）。
- [ ] **Step 1:** 失敗するテストを書く。`it('parseMini renders links, images and html as plain text')`（`[x](http://…)`、`![x](…)`、`<img onerror=…>`）、`it('fenced code keeps its text verbatim and is not highlighted')`、`it('an unterminated fence at the end of a stream renders as code so far')`、`it('user and answer text start at the same left edge')`、`it('answer text is operator ink and user text is bakelite')`、`it('cord shows flowing while streaming, solid when complete, cut when partial or stopped, unknown when unknown')`、`it('each cord state has its word next to it')`、`it('partial and stopped answers say they are not sent as context')`、`it('an unknown-outcome answer says the relay may have completed the request')`、`it('stamp appears only after the answer has meta and uses fixed fallback wording')`、`it('elapsed time uses the injected clock and is monospace')`、`it('the ledger is a single live region only for the answer status, never for each streamed chunk')`（チャンクごとに読み上げない。完了時に 1 回）、`it('the older-context line appears when context was trimmed')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。余白列 104px（900px 以下 88px）。本文は 1 段、最大 68ch。
- [ ] **Step 4:** V。変異確認: `parseMini` がリンクを `<a>` にするとテストが落ちる。
- [ ] **Step 5:** 撮影と批評。長い日本語、長いコード行（横スクロールはコードブロック内だけ）、ストリーム中、部分、結果不明、の 4 状態を撮る。
- [ ] **Step 6:** コミット `feat(desktop): call ledger transcript with cord states and route stamp`

### Task 15: 入力欄、ルート選択、送信 / 切断キー — **UI タスク**

**Files:**

- Create: `apps/desktop/src/features/composer/{Composer.tsx,RoutePicker.tsx,useRoutes.ts}` と各テスト

**Interfaces:**

- Consumes: `Key`（Task 10）、`createAdminClient`（`@frapto/api-client`、ルート一覧の読み取り）。
- Produces: `<Composer busy onSend(text) onStop disabled route routes onRoute />`、`useRoutes(client): { routes: string[]; status }`。選択肢は `frapto/auto` と `route:<name>`（D7）。

- [ ] **Step 0:** `packages/api-client` のルート一覧のメソッド名を `grep -n "listRoutes\|routes" packages/api-client/src/client.ts` で確認する（無ければ止めて報告）。名前は D7 の形式検査を通す。
- [ ] **Step 1:** 失敗するテストを書く。`it('Enter sends and Shift+Enter inserts a newline')`、`it('Enter during IME composition does not send')`（`compositionstart` / `compositionend` と `isComposing` の合成イベント）、`it('empty or whitespace-only input cannot be sent')`、`it('input above 32000 characters is refused with the fixed message and is not truncated silently')`、`it('while busy the send key becomes the disconnect key and Escape does the same')`、`it('disconnect tells the user that the relay may still finish the request')`、`it('the draft survives a failed send and is restored')`、`it('route picker lists frapto/auto first and only well-formed route names')`、`it('route picker is disabled while busy')`、`it('routes load failure shows a fixed message and keeps frapto/auto')`、`it('draft text is never written to storage')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。
- [ ] **Step 4:** V。変異確認: `isComposing` 検査を外すとテストが落ちる。
- [ ] **Step 5:** 撮影と批評（空、入力中、送信中 = 切断キー、エラー）。
- [ ] **Step 6:** コミット `feat(desktop): composer with route picker and disconnect key`

### Task 16: チャット画面の統合（保存、文脈、回復）

**Files:**

- Create: `apps/desktop/src/features/chat/{ChatScreen.tsx,useChatSession.ts}` と各テスト
- Modify: `apps/desktop/src/App.tsx`（`Gate` + `ConversationIndex` + `ChatScreen`、`store` は Tauri のときは `TauriStore`、web モードは `MemoryStore`）

**Interfaces:**

- Consumes: Task 4、5、8、9、12〜15。
- Produces: `useChatSession(store, backendFactory, conversationId)`。送信の順序: (1) ユーザーエントリを `append`（`complete`）、(2) 応答エントリを `append`（`pending`）、(3) `runTurn`、(4) 終了時に `finish`（状態、テキスト、刻印）。

- [ ] **Step 0:** D8、D10 を確認する。
- [ ] **Step 1:** 失敗するテストを書く。`it('send appends the user entry then a pending answer before the request starts')`、`it('complete answer is finished with complete and its stamp')`、`it('a cut stream is finished as partial with the text that arrived')`、`it('a 504 is finished as unknown and the next send does not include that exchange')`、`it('stop finishes the entry as stopped')`、`it('switching conversations mid-stream aborts and finishes the entry as stopped')`、`it('on startup pending entries are recovered to unknown before the list renders')`、`it('a store failure during finish shows the fixed message and keeps the text on screen')`、`it('context sent to the relay excludes non-complete exchanges and trims to 48000 chars')`、`it('the first user line becomes the title when the title is the default, capped at 120 characters')`、`it('sending is blocked while the connection is lost and says why')`、`it('reconnect after lost does not resend anything')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する。**自動再送は存在しない**（接続が戻っても何も送らない）。
- [ ] **Step 4:** V ＋ `pnpm --filter frapto-desktop build` と `check-dist`。変異確認: 終了時の `finish` を呼ばないとテストが落ちる、`unknown` を文脈に含めると落ちる。
- [ ] **Step 5:** 撮影と批評（初回の空状態 = 「経路を選んで最初の 1 行を送ってください」、会話中、ストリーム中、結果不明）。
- [ ] **Step 6:** コミット `feat(desktop): chat screen with persistence, context policy and recovery`

### Task 17: E2E 基盤と秘密情報の検査

**Files:**

- Create: `apps/desktop/{playwright.config.ts,e2e/global-setup.ts,e2e/support/{relay.ts,fixtures.ts,shoot.ts,measure.ts,audit.ts,secrets.ts}}`、`apps/desktop/e2e/tests/{secrets.spec.ts,csp.spec.ts,smoke.spec.ts}`
- Modify: `apps/desktop/package.json`（`e2e` スクリプト、`@frapto/relay-testkit` を devDependency のワークスペース参照）

**Interfaces:**

- Produces: `startRealRelay` / `startFakeUpstream`（`@frapto/relay-testkit`）を包む `withRelay(opts)` フィクスチャ。`securityViolations(page)`（`securitypolicyviolation` を収集）。`scanForSecrets(page, secrets[])`（DOM、URL、`localStorage`、`sessionStorage`、IndexedDB、Cookie、console、ネットワーク要求の URL を走査）。

- [ ] **Step 0:** `packages/relay-testkit/src/{realRelay.ts,fakeUpstream.ts,scripted.ts}` と `apps/relay-desktop/e2e/{support,tests}/*`、`playwright.config.ts` を読み、(a) 実 Relay が UI の Origin（`http://127.0.0.1:4174`）を許す設定の入れ方、(b) 偽上流のスクリプト（`stallAfterChunks`、`releaseStalled`、途中切断、504）の API を確認する。ここで使うのは**ビルド済みの Relay バイナリ**（`buildRelay()`）で、Go は変更しない。
- [ ] **Step 1:** 失敗するテストを書く。`smoke.spec.ts`: `it('connects to a real relay and sends one message to the fake upstream')`。`secrets.spec.ts`: `it('the token appears nowhere: dom, url, storage, cookies, console, network urls')`（全ゲート画面と会話中の台帳で）、`it('the token pasted into the manual form is cleared from the field after connecting')`、`it('a model reply that echoes the token is masked on screen')`。`csp.spec.ts`: `it('no securitypolicyviolation during connect, send, stream, stop and delete')`。
- [ ] **Step 2:** 失敗を確認する（`pnpm --filter frapto-desktop e2e --workers=2`。環境の作法は Global Constraints の最後の段落）。
- [ ] **Step 3:** 実装する。`global-setup` は relay バイナリをビルドして `FRAPTO_E2E_RELAY_BIN` を設定。UI は `vite build --mode web && vite preview --port 4174`（`webServer`）。
- [ ] **Step 4:** V ＋ e2e 全件。**固定の待ちを使っていない**こと（Task 19 の走査が入る前でも守る）。変異確認: トークンを `localStorage` に書く変更を一時的に入れると `secrets.spec.ts` が落ちる（戻す）。
- [ ] **Step 5:** （撮影の道具 `shoot` の動作確認のみ。批評は各 UI タスクで済み）
- [ ] **Step 6:** コミット `test(desktop): e2e harness with real relay and secret scanning`

### Task 18: E2E 配信シナリオ（フォールバック、途中切断、504、停止、再起動）

**Files:**

- Create: `apps/desktop/e2e/tests/{stream.spec.ts,outcome.spec.ts,persist.spec.ts,relaylife.spec.ts}`

**Interfaces:**

- Consumes: Task 17 のフィクスチャ。

- [ ] **Step 0:** 偽上流のスクリプト種別を確認する。
- [ ] **Step 1:** 失敗するテストを書く。`stream.spec.ts`: `it('streams text into the ledger and ends with a complete cord and a route stamp')`、`it('shows the fallback target and the fixed fallback wording in the stamp')`、`it('model text containing ANSI, bidi and html is shown as plain safe text')`。`outcome.spec.ts`: `it('a stream cut midway keeps the partial text, shows a cut cord and is not retried')`（上流の受信回数で確認）、`it('a 504 shows unknown outcome and the next message does not carry that exchange')`（Relay へ届いた 2 回目のリクエストの `messages` を検査）、`it('stop ends the wait, keeps the text so far and says the relay may still finish')`（`stallAfterChunks` で保持 → 停止 → `releaseStalled`）。`persist.spec.ts`: `it('conversations survive a page reload in web mode only through the store contract')`（web モードの `MemoryStore` はリロードで消える、と固定。**永続化そのものは Rust 側のテストと UNVERIFIED に任せる**と明記する）、`it('delete and delete all remove conversations from the list')`。`relaylife.spec.ts`: `it('shows the missing-relay gate when the relay is killed and recovers after restart without resending')`、`it('a rotated token leads to auth_failed with no token text on screen')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装する（E2E なので、テストが通らない原因が製品のバグならタスク 4、15、16 に戻って直す。テスト側に待ちを足して隠さない）。
- [ ] **Step 4:** V ＋ e2e（`--workers=2`）。**固定の待ちは禁止**: 待ちは `expect(...).toHaveText`、`expect.poll`、`releaseStalled()` などの明示的な合図だけ。変異確認: 再試行を足す変更を一時的に入れると「途中切断」のテストが落ちる（戻す）。
- [ ] **Step 5:** `shoot` で各状態（完了、フォールバック、部分、結果不明、停止）を撮る。
- [ ] **Step 6:** コミット `test(desktop): streaming, outcome and relay lifecycle e2e`

### Task 19: a11y、マトリクス、デザイン検査、批評、固定待ちの走査

**Files:**

- Create: `apps/desktop/e2e/tests/{a11y.spec.ts,keyboard.spec.ts,matrix.spec.ts,design-probe.spec.ts,ja-wrap.spec.ts}`、`apps/desktop/e2e/no-fixed-sleeps.test.ts`（vitest。`e2e/**/*.ts` を走査）

**Interfaces:**

- Consumes: `e2e/support/{measure,audit}.ts`。

- [ ] **Step 0:** `apps/relay-desktop/e2e/tests/{a11y,keyboard,matrix,design-probe,ja-wrap}.spec.ts` と `support/measure.ts` を読み、同じ作法で Desktop 用に書く。
- [ ] **Step 1:** 失敗するテストを書く。`a11y.spec.ts`: `it('axe finds no wcag2a, wcag2aa or wcag21aa violation in light and dark on every gate and on the chat screen')`。`keyboard.spec.ts`: `it('every control is reachable and the focus ring is at least 2px')`、`it('Escape disconnects a stream and returns focus to the composer')`。`matrix.spec.ts`: `it('no horizontal scroll from 900 to 1600 px in ja and en, light and dark')`。`design-probe.spec.ts`: Design plan の機械検査（影 0、グラデーション 0、角丸 ≤6px、左端 x 一致、背景の塗り分け無し、Operator ink と Bakelite の色、回線 4 形）。`ja-wrap.spec.ts`: `it('long Japanese lines wrap within 34 characters per line and never overflow')`。`no-fixed-sleeps.test.ts`: `it('e2e sources contain no waitForTimeout and no setTimeout-based sleep')`。
- [ ] **Step 2:** 失敗を確認する。
- [ ] **Step 3:** 実装（違反が出たら製品を直す。テストの閾値を緩めない）。
- [ ] **Step 4:** V ＋ e2e 全件（`--workers=2`、直列）。変異確認: `no-fixed-sleeps.test.ts` は `waitForTimeout(1)` を 1 行足すと落ちる（戻す）。`design-probe` は `box-shadow` を 1 つ足すと落ちる（戻す）。
- [ ] **Step 5:** 全画面を light / en / 1280、dark / ja / 1280、light / ja / 900 で撮り、Read で見て、**全体を通した批評**（吹き出しに見える箇所、表に見える箇所、SaaS のチップに見える箇所が無いか）を書く。
- [ ] **Step 6:** コミット `test(desktop): a11y, matrix, design probe and no-fixed-sleep guard`（本文に批評）

### Task 20: 文書、CI、followups、受け入れチェックリスト

**Files:**

- Create: `docs/desktop.md`、`docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a-followups.md`
- Modify: `.github/workflows/desktop.yml`（Desktop のジョブを**追加**。実行はされていない = UNVERIFIED）、`CLAUDE.md`（Phase 文書の一覧に 1 行）

**Interfaces:** なし（文書）。

- [ ] **Step 0:** `docs/relay-desktop.md`、`.github/workflows/desktop.yml` の構成を読む。
- [ ] **Step 1:** 文書のテスト（あれば）: ルートの docs チェック（`pnpm lint` の prettier）。`docs/desktop.md` に「実行方法」「セキュリティモデル（トークン、CSP、capability、DB の平文保存と権限）」「会話の保存場所と削除方法」「検証済み / 未検証」「手動受け入れチェックリスト」「未署名配布の注意」を書く。
- [ ] **Step 2:** 手動受け入れチェックリスト（実機の WebView で人が行う）: 起動、Relay 検出、Relay 起動の申し出、送信、ストリーム、停止、フォールバックの刻印、途中切断、アプリ再起動で会話が残る、削除、すべて削除、日本語 IME での Enter、ダーク、拡大、スクリーンリーダー。
- [ ] **Step 3:** followups に、4a-2（添付、`/image`、`/video`、検索トグル、コードの色分け、コピー、`provider/model` の入力、プロバイダ設定ウィザード）、会話の暗号化、接続コードの共有パッケージ化（D13 の重複の解消）、会話エクスポート、Relay 側の中断（`cancel`）の可否、既知のフレーク、固定の待ちの例外（あれば）を書く。
- [ ] **Step 4:** V ＋ `pnpm test:scripts`、`pnpm check:notice:desktop`（ビルド後）、`pnpm check:bundle:desktop`、`git diff --stat 8313449 HEAD -- relay/ spec/`（空）。CI の YAML は `node -e` で構文だけ確認し、「実行していない」と書く。
- [ ] **Step 5:** （UI 無し）
- [ ] **Step 6:** コミット `docs(desktop): phase 4a docs, ci job and followups`

---

## Phase 4b（範囲外。概要のみ）

コーディング画面（仕様 §8.3）。`frapto` CLI を sidecar として同梱し、`frapto app-server` を標準入出力の JSON-RPC 2.0（改行区切り）で起動する（仕様 §7.8、`packages/app-server-protocol` と `packages/app-server-client`、終了時の孤児プロセス掃除 `sweepOrphans`）。`session.start / send / interrupt / undo / list / resume` と通知（`message.delta`、`tool.proposed`、`tool.output.delta`、`tool.completed`、`turn.completed`）を画面に映し、`approval.request` は承認カード（承認 / 拒否 / 常に承認）で扱う。ここで**自動承認を作らない**ことと、ツール出力を信頼しない境界（`wrapToolResult`）を 4a の台帳と同じ安全策で通すことが要点。配布サイズ（仕様 §14 の目標 60MB 未満）と、4a の `desktop-store` の流用（セッション一覧の保存）は別計画で決める。4b の計画は 4a の完了後に別ファイルで書く。

---

## UNVERIFIED（本計画の実行環境で確認していないこと。「CI が緑」と書いてはならない）

- Tauri シェルの**ビルドと実行**（`tauri build`、`tauri dev`、実際のウィンドウ、コマンド呼び出し、sidecar の起動と終了、`app_data_dir()` の実際のパス）。`cargo check` は計画時に `pkg-config --exists webkit2gtk-4.1` が真（WebKitGTK 2.52.6、`libwebkit2gtk-4.1-dev`、`libgtk-3-dev` あり）だったので試せる見込みだが、新しい環境では無いことがある。試せなければ「UNVERIFIED: not built or run in the authoring environment」と書く。
- **実 WebView** での挙動: WKWebView / WebView2 / WebKitGTK での `fetch` のストリーム読み取り、`tauri://localhost` からの CORS（仕様 §4.4 は許可するが、E2E は `http://127.0.0.1:4174` の Origin を許す設定で代替している）、CSP の実効性、`ipc:` 経由のコマンド。
- 実際の **IME**（日本語変換中の Enter）、スクリーンリーダー（NVDA / VoiceOver）、強制カラー、実際のズーム、Windows / macOS のフォント。
- **SQLite の永続化を Tauri 経由で**（再起動後に会話が残ること）。Rust の `desktop-store` は `cargo test` で検証するが、アプリ経由の往復は手動チェックリストで行う。Windows の ACL（0600 相当）、macOS / Windows でのクロスビルドは未確認。
- 実際のプロバイダ、モデルの品質、実速度での動き（回線の流れの速さ）、`word-break: auto-phrase`（Chromium 119 以降のみ）。
- CI のジョブ（追加するだけで、実行していない）。署名と公証（D5 のとおり未署名配布）。
- 未署名の配布物のサイズ（仕様 §14 の 60MB 目標）。

---

## 完了条件

- [ ] Task 1〜20 がすべて完了し、各タスクが「失敗するテスト → 実装 → 成功」の順でコミットされている。UI タスク（T10、T12〜T15、T16 の画面、T19）のコミット本文に「批評: 見つけたこと / 直したこと / 残したこと」が 3 行以上ある。
- [ ] 標準検証ルーチン V が最終コミットで全て通る: `pnpm lint; echo $?` が 0、`node_modules/.bin/prettier --check .; echo $?` が 0、`pnpm -r typecheck`、`apps/desktop`、`packages/relay-client`、`packages/agent-core` の vitest、`pnpm check:pins`、`pnpm gen:check`、`pnpm check:notice:desktop`、`pnpm check:bundle:desktop`、`pnpm test:scripts`。
- [ ] `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p desktop-store` が通り、TS の契約テストと同じベクタを通している。`pnpm check:shell:desktop` は通った、または UNVERIFIED と明記されている。
- [ ] Playwright（`--workers=2`）の全件が通り、**固定の待ちが無い**（`no-fixed-sleeps.test.ts` が通る）。`securitypolicyviolation` が 0 件、秘密の走査が 0 件。
- [ ] `git diff --stat 8313449 HEAD -- relay/ spec/` が空。`apps/relay-desktop` と `packages/ui` に差分が無い。`packages/relay-client` の変更は Task 2 だけで、既存テストが無修正で通る。
- [ ] `docs/desktop.md` に検証済み / 未検証、手動受け入れチェックリスト、平文保存の注意が書かれている。followups に 4a-2 とデザインの宿題がある。
- [ ] 上の UNVERIFIED の一覧が最終報告に含まれ、「CI が緑」「実機で確認した」と書いていない。
