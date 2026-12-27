# Frapto Relay Phase 2b（Relay Desktop の仕上げ: AI アシスタント・シミュレート・ログ・アクセシビリティ）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **UI タスクの実装者への必須事項（ユーザー指示・メモリ規則）:** 「Frapto の UI は凝る」。**UI を書く各タスク（下の各タスクに「UI タスク」と書いてある）の実装者は、最初に `frontend-design:frontend-design` スキルを Skill ツールで起動し、その手順（美的方向 → 既定の型との照合 → 実装 → 自分の目で批評）に従う。** 方向づけは `docs/superpowers/specs/2026-12-19-relay-desktop-ui-design.md`（以下「UI デザイン計画」）と、本書の「Design plan（Phase 2b）」で決定・見直し済みで、**拘束力がある**。実装者は方向を作り直さず、その枠の中で細部（間隔・曲線・アイコン・マイクロインタラクション）を凝る。各 UI タスクの末尾の「スクリーンショット批評」は省略不可（「共通 UI 手順」）。

**Goal:** Phase 2a-2 で「枠だけ」残した 3 つ（AI アシスタント、シミュレート、ログの大量表示）と、followups の UI 持ち越し・アクセシビリティ・i18n・空 / エラー状態を仕上げ、Relay Desktop を「設定を読めない人でも、なぜそう流れたかを知り、安全に直せる」状態にする。具体的には (1) 右パネルの **AI アシスタント**（ローカルの Relay 経由・`packages/agent-core` の安全部品を使用・**ツール実行なし**・読み取りの説明と診断だけ・秘密は必ず伏せてから送る・変更は必ず人が確認する）、(2) ルート画面の **シミュレート**（実在する `POST /routes/{name}:simulate` を使った dry-run。コードが試行順に光る）、(3) **ログの仮想化とフィルター**（数千件でも軽く、キーボードで読める）、(4) アクセシビリティ・ja / en の欠け・空 / エラー状態の総点検。

**Architecture:** 新しいバックエンドは無い（Go は凍結）。UI 側に 3 つの層を足す。(1) `packages/agent-core` に **ブラウザ安全な入口** `@frapto/agent-core/browser`（`createRedactor`・`createDisplay`・`capText`・`wrapToolResult` / `UNTRUSTED_DATA_RULE`・`limits`）を足す。現在の `index.ts` は `node:*` を引く（`loop.ts` の `node:crypto`、`relay-client` の `node:http`）ので WebView からは import できない。`wrapToolResult` 一式を `untrusted.ts` に**移して `loop.ts` から再エクスポート**する（挙動不変）。(2) `apps/relay-desktop/src/features/assistant/`: 純粋な **文脈パック**（Admin API の読み取り結果 → 伏せ字・上限・「信頼できないデータ」の包み）、**返信の解析**（テキストと「設定の提案」を分ける。提案は検証だけで適用しない）、`useAssistant`（既存の `client.chat`（`POST /v1/chat/completions`、非ストリーミング）を使う。履歴はメモリのみ）、パネル UI。モデルからの変更は **設定エディタの下書きに入れるだけ**で、差分表示 → 人が既存の ETag 付き保存を押す、の既存の経路を通る（アシスタント自身は書き込み API を呼ぶコードを持たない）。(3) ルートのシミュレートは `client.simulateRoute` の結果を **再生の計画**（純粋関数）に変え、パッチ盤のコードを順に光らせる。ログの仮想化は依存なしの窓表示フック（固定行高）。

**Tech Stack:** 既存のものだけ。**新しい npm 依存は 0 件**（`@frapto/agent-core` の `workspace:*` を `relay-desktop` に足す 1 行は例外で、`pnpm check:pins` を通す。`@tanstack/react-virtual` は入れない【計画時の判断】）。新しい Rust 依存も 0 件。

---

## 計画時の判断（brainstorming の記録。人が居ないので、最も安全な既定を選び、理由を残す）

| #   | 論点                                                                | 決めたこと                                                                                                                                                                                                                                                                                                                                                                                                                                      | 理由・却下した案                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | アシスタントを動かす場所                                            | **WebView 内で、Relay の `/v1/chat/completions` を 1 回呼ぶだけ**（`client.chat`、非ストリーミング）。agent-core は**部品**（伏せ字・端末 / 表示の無害化・信頼できないデータの包み）だけを使い、`runTurn`（ツールループ）は使わない。                                                                                                                       | ツール実行なしの要件に、ループは不要。`app-server` の sidecar を足す案は Tauri が検証できないこの環境では危険（UNVERIFIED が増える）。ストリーミングは見送り（`createDisplayStream` は後で足せる。followups）。                                      |
| D2  | agent-core をブラウザで使う方法                                     | `exports["./browser"]` を新設し、`loop.ts` から `wrapToolResult` 一式を `untrusted.ts` に**移動**（`loop.ts` は再エクスポート）。`browser.ts` は `node:*` と `@frapto/relay-client` を import しない。静的テストで import グラフを検査し、Vite のビルドでも確かめる。                                                                                         | 全体を `index.ts` で import するとバンドルに `node:http` が入り壊れる。部品の複製は、伏せ字の抜けが片方だけに出る危険。                                                                                                                            |
| D3  | アシスタントが見られるもの                                          | **許可リスト方式**。設定（TOML）・ルート・プロバイダー・キー（`AssistantSafeKey`: `masked` と `ref` が無い）・ヘルス・ログの**メタデータ**（本文は元々存在しない）。設定は認証情報リテラルの行を丸ごと置換し、さらに登録済みの秘密（Relay のトークン）を伏せ、環境変数**名**は残す（値は存在しない）。                                                  | 「秘密を伏せてから渡す」を、**伏せ字を通らない経路を作れない形**にする。文脈を作る関数だけが Admin API の結果をモデル向け文字列に変える（他の場所で `JSON.stringify` して渡さない。ESLint の `no-restricted-imports` で `client.chat` の直呼びを禁止）。 |
| D4  | 送信前の確認                                                        | 初回と、**文脈の中身が変わったとき**は、送る内容（件数・伏せた数・概算トークン）を「回線モニター」に出して「この内容で送る」を押させる。既定は毎回プレビューを表示（展開で全文）。「次から確認しない」は付けない。                                                                                                                                           | 利用者が自分の設定の何が外に出るか見えるのが目的。Relay 経由とはいえ上流のプロバイダーに設定の断片が渡る。                                                                                                                                        |
| D5  | 変更の扱い                                                          | アシスタントは**提案**（TOML の断片または全文）を返せる。UI は提案を検証（サイズ・認証情報リテラルなし・`[server]` の許可 Origin / トークン関連キーを触らない）して「設定エディタで確認する」ボタンだけを出す。押すと**設定エディタの下書きに入れて画面を移すだけ**。保存は既存の「差分を見る → Save（`If-Match`）」。**自動適用・自動保存・モードによる緩和は無い。** | 変更系の自動承認なし（ユーザー拘束）。新しい書き込み経路を作らないので、412 / 428 の既存の保護がそのまま効く。                                                                                                                                      |
| D6  | モデル出力の扱い                                                    | 信頼できない。**プレーンテキストとコードブロックだけ**を描画（リンク・画像・HTML・Markdown の装飾は描画しない）。`createDisplay` を通して制御文字・双方向制御・ANSI を除き、伏せ字をもう一度かける。エラー文に Relay / 上流の文面を**そのまま出さない**（`type` から固定の i18n 文言）。                                                                     | CSP でリモート画像は元々だめだが、描画しないことを一次の防御にする（多層）。                                                                                                                                                                      |
| D7  | シミュレートの意味                                                  | 既存の `simulateRoute`（上流を呼ばず状態を変えない）の**試行順 + 理由**を、コードが順に光る再生にする。`reason` は閉じた集合のラベル（`circuit_open` `all_keys_disabled` ほか）に写し、未知の理由は「理由は不明です」と固定文言。「ドライラン: 何も送っていません」を常に表示。                                                                              | Relay 側の変更なしで足りる（API は 2a-1 で実装済み）。リクエスト本文を渡すシミュレートは Go の変更が要るので範囲外。                                                                                                                               |
| D8  | ログの仮想化                                                        | 依存なしの窓表示。**行の高さを固定**（幅の段ごとの CSS 変数）し、window のスクロールから見える範囲 ± オーバースキャンだけ描画。キーボードの移動先は窓の外でも描画する。`content-visibility` に頼る 2a-2 の方式は、数千件の DOM ノード数とフォーカス移動に弱いので置き換える。                                                                              | 新しい依存を入れない。固定高なので計測（ResizeObserver）が要らず、テストが決定的。長い名前は折り返さず省略 + `title` + 詳細で全文。                                                                                                                |
| D9  | フィルター                                                          | 既存（ルート・失敗のみ・検索）に **状態の種別（成功 / フォールバック経由 / 失敗）** と **ターゲット** を足す。時間範囲は壁時計を使わず「いま読み込んでいる範囲」のみ（件数で上限を表示）。クライアント側の絞り込みと、サーバーに渡せるもの（`route` `errors`）を分ける。                                                                                    | 「最近 1 時間」はテストが壁時計に依存する。サーバーの `since` は将来の拡張。                                                                                                                                                                      |
| D10 | followups のうち扱うもの                                            | UI の持ち越し（Task 1, 2）だけ。Go に要るもの（`X-Frapto-Warning` の公開、キーのイベント、Windows の graceful stop など）は**扱わない**（凍結。followups に残す）。ライセンス文の同梱（リリースブロッカー）は配布の段取りなので別計画（本書の範囲外と明記）。                                                                                              | Go は凍結。ライセンス同梱はビルド・配布の仕事で、UI の仕上げと切り離す。                                                                                                                                                                          |
| D11 | Tauri                                                               | **UNVERIFIED のまま**。このフェーズで `src-tauri/` は触らない（CSP は変えない: 新しい接続先は無い）。`csp.test.ts` で一致を引き続き強制。                                                                                                                                                                                                                  | WebKit / GTK が無い。検証できたと書かない。                                                                                                                                                                                                       |
| D12 | 利用量グラフ・モデル画面・自動起動・自動更新・ストリーミング・署名 | **範囲外のまま**。                                                                                                                                                                                                                                                                                                                                   | ユーザー指示の範囲外。ラックの無効項目は残す。                                                                                                                                                                                                    |

## 依存と実施順

Task 1 → 2（followups。ここで a11y の下地を直す）→ 3（デザイントークンとプリミティブ）→ 4（agent-core のブラウザ入口）→ 5 → 6 → 7（アシスタントの純粋な層とフック）→ 8（パネル UI）→ 9（提案の受け渡しと各画面の入口）→ 10 → 11（シミュレート）→ 12 → 13（ログ）→ 14（i18n・空 / エラー・a11y の総点検）→ 15（スクリーンショット総点検・文書・完了処理）。**すべて逐次**（Playwright のフルスイートとビルドは重いので並列にしない）。Task 10〜13 はアシスタントとは独立だが、`routes.css` / `logs.css` / `i18n/*.json` を共有するので並列にしない。

---

## Design plan（Phase 2b）

`frontend-design:frontend-design` の手順で作成（題材: 手元で動く AI モデルの API 中継器 Relay の管理画面。利用者: 無料枠のキーを何本も抱える開発者と、設定ファイルを触りたくない中級者。この段階の主な仕事: **「なぜそこに流れたか」を問い、安全に直す**）。UI デザイン計画（Enamel / Panel / Bakelite / Brass / Lamp / Cord、交換機の語彙）は**捨てず進化させる**。

### トークン（既存 7 色 + 新規 1 色）

| 名前           | 値（light / dark）          | 役割                                                                                                                                                                                                 |
| -------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enamel         | `#E8ECEA` / Bakelite の地   | 地（既存）                                                                                                                                                                                           |
| Panel          | `#F5F7F5` / `#262D31`       | 面（既存）                                                                                                                                                                                           |
| Bakelite       | `#1D2326` / Enamel の文字   | 文字・濃い面（既存）                                                                                                                                                                                 |
| Brass          | `#B58A3C` / 既存のダーク値  | 選択・フォーカス・コード（既存。**アシスタントの色には使わない**）                                                                                                                                   |
| Lamp / Cord    | 既存（緑・赤・青）          | 正常・失敗・休止（既存。シミュレートの「光る」は Brass、休止のターゲットは Cord blue で薄く）                                                                                                        |
| **Operator ink** | `#5B4B8A` / `#B7ABE3`（新） | **モデルが書いたものだけ**に使う印字インクの色。アシスタントの伝票の縁と「Assistant」の刻印にだけ使う。Relay 自身の事実（ランプ・ログ・差分）には決して使わない。コントラストは Panel 上で 4.5:1 以上（axe で検査） |

- 出所を**色だけで示さない**: 伝票の左端に菱形の刻印 ◇ と文字「Assistant」を必ず伴う（色覚・ダーク・高コントラスト）。「モデルが言っていること」と「Relay が知っていること」が一目で違う、がこの色の唯一の仕事。

### 書体・形

- Schibsted Grotesk（本文 14px、行間 1.6）、Martian Mono は数値・ID・コードブロック（TOML の提案）だけ。スケール 12 / 14 / 16 / 20 / 28（既存）。見出しは太さと大きさだけ。全部大文字のラベルは使わない。
- 形: ストリップ（3px 角丸、影なし）。**新しい形は「伝票（slip）」1 つだけ**: 左端に **パンチ穴の縁**（`radial-gradient` の点の列。装飾ではなく「ここから先はモデルの発言」の境界）、右端は直角。交換手の通話票の語彙。

### レイアウト（ワイヤーフレーム）

アシスタント（右パネル 320px。900px 未満はオーバーレイでダイアログ扱い）:

```
┌ Assistant ───────────────  [×] ┐
│ ルート: [ fast ▾ ]   ◉ 待機中   │   ← 使うルートと状態ランプ（形 + ラベル）
├────────────────────────────────┤
│ ┊◇ Assistant                   │   ← 伝票: ┊ = パンチ穴の縁（Operator ink）
│ ┊ このルートは groq が休止中   │
│ ┊ のため openai に流れます。    │
│ ┊ ┌ 提案: 設定を 1 か所変更 ─┐ │   ← 提案の伝票。コードは Mono
│ ┊ │ [routes.fast] …          │ │
│ ┊ └ [設定エディタで確認する]─┘ │   ← 唯一の操作。押すと下書きに入るだけ
│                                │
│   あなた                       │   ← 自分の発言は伝票にしない（右寄せの素の行）
│   なぜ fast は openai に？     │
├────────────────────────────────┤
│ 回線モニター: 送る内容           │   ← 送信前に必ず見える（D4）
│  設定 38 行 · ルート 3 · ログ 20 │
│  伏せた値 2 · 約 1,900 トークン  │
│  [全文を見る]  [この内容で送る]  │
│ [ 質問を入力…               ]  │
└────────────────────────────────┘
```

シミュレート（ルート画面のパッチ盤の下。既存のパッチ盤の語彙のまま）:

```
 入口 fast ○━━━━━●  groq/llama-3.3-70b      ① 試す          ← コードが順に Brass で光る
              ╲━━━●  openai/gpt-4o-mini     ② circuit_open   ← 休止は Cord blue で薄く
 [ シミュレート ]  ドライラン: 何も送っていません。モデル: [ fast ▾ ]
```

ログ（窓表示 + 右端の巻き尺）:

```
┌ フィルター: [すべて|成功|フォールバック|失敗] [ルート▾] [検索…]  412 / 1,980 件 ┐
│ 12:01:03  fast   openai/gpt-4o-mini   200  420ms  Y     ▕│ ← 巻き尺: 全体の位置と
│ 12:00:58  fast   groq/llama-3.3-70b   429  …      x     ▕▌   失敗・分岐の目盛（1px 刻み）
│ …（見えている 24 行だけ描画）                           ▕│
└──────────────────────────────────────────────────────────┘
```

配置: 本文は左揃え。数値列は右揃えの Mono。パネル内の伝票は左揃え、自分の発言だけ右寄せ（話者の区別を位置でも示す）。

### 原則

1. **出所が見える**: モデル出力は必ず伝票（形 + 刻印 + Operator ink）に入る。Relay の事実とは混ざらない。
2. **送るものが見える**: 回線モニターで、送信前に件数・伏せた数・全文を確認できる。
3. **提案は差し込み口まで**: アシスタントは「プラグを差す穴」までしか届かない。差すのは人（設定エディタの保存）。
4. **ここだけ大胆に**: 伝票とパンチ穴の縁（アシスタント）。残り（シミュレートの光るコード、巻き尺）は既存の語彙の延長で静かに。
5. 動き: ユーザー操作に応える動きだけ（シミュレートの点灯の再生、提案の「差し込み」）。`prefers-reduced-motion` では最終状態を即時表示。

### 既定の型との照合（review against generic defaults）

最初の案は「右パネルにチャット風の吹き出しを並べ、AI の発言は紫のグラデーションのアイコンと丸い角、ストリーミングのカーソル点滅」で、これは**どのアプリのチャットにも出てくる型**（SaaS のカード + 紫グラデの AI マーク + 丸い吹き出し）だった。変えた点: (1) 吹き出しをやめ、交換手の通話票に由来する**伝票**（パンチ穴の縁・直角の右端・影なし）にした。話者の区別は丸みや色ではなく**位置（自分の発言は右寄せの素の行）と刻印 ◇ + 文字**で示す。(2) 紫は AI ブランドの色としてではなく、「モデルが書いた」ことだけを示す**印字インク**として、Relay の事実と取り違えないための機能に限定した（Brass はコード・選択・フォーカスの専用のまま）。グラデーションは使わない。(3) 「考え中…」の点滅カーソルやストリーミングの演出をやめ、状態は既存のランプ（形 + ラベル）で出す。(4) ログの大量表示は「無限スクロールのカード」ではなく**巻き尺**（全体の位置と失敗の目盛）にした。巻き尺は ticker tape（目盛の帯）というダッシュボードの語彙から来ており、飾りではなく数千件の中の現在地を示す。(5) 新しい色は 1 色だけで、クリーム + テラコッタ、近黒 + 蛍光、新聞風の罫線、同寸のカード + 影、大文字の見出しラベルのどれにも寄っていない。冒頭の大きな数字 + 補助統計も使わない（回線モニターは数値を並べるが、見出しではなく**送信前の確認の文**に埋め込む）。

---

## Global Constraints

- **レイアウト**: 変更は `apps/relay-desktop/src/`、`apps/relay-desktop/e2e/`、`packages/ui/`、`packages/agent-core/`（`browser.ts` の追加と `loop.ts` からの `untrusted.ts` の切り出しだけ）、`docs/relay-desktop.md`、followups 文書。**Go のコード（`relay/`）と `spec/` は変更しない**（`git diff --stat f5dcdac HEAD -- relay/ spec/` が空であること。生成物 `packages/api-client/src/generated` も変えない）。`src-tauri/` は変更しない。
- **SPDX**: 新規の `.ts` `.tsx` `.mjs` の先頭に `// SPDX-License-Identifier: Apache-2.0`（CSS は `/* … */`）。
- **依存の衛生**: すべて完全固定。**新しい npm 依存は 0 件**（`relay-desktop` → `@frapto/agent-core` の `workspace:*` の 1 行だけ例外。`pnpm check:pins` を通す）。足したくなったら止まって報告する。`.npmrc` は変えない。
- **秘密情報の衛生（最重要。2a-2 のものを全部引き継ぐ。足すもの）**:
  - トークン・キーの値は、**モデルに送る文脈・プレビュー・履歴・提案・エラー・`console.*`・URL・ストレージ・DOM** のどれにも現れない。Relay のトークンは `Secret` のまま扱い、`createRedactor().add(secret)` に登録するときだけ `reveal()` する（`Secret` を文字列に展開して保持しない）。キーは `AssistantSafeKey` を通ったものだけを文脈に入れる（`masked` / `ref` を持たない）。
  - 設定（TOML）は、認証情報リテラルを含む行を**行ごと置換**（`[redacted line]`）してから文脈に入れる。`hasCredentialLiterals`（`features/config/literals.ts`）が真になる提案は**提示しない**。
  - **モデル出力・ツール出力・ログの文字列・設定の中のコメントはすべて信頼できない**。文脈に入れるときは `wrapToolResult` で境界を付け、`UNTRUSTED_DATA_RULE` をシステムプロンプトに入れる。モデルの返信は `createDisplay` を通し（制御文字・ANSI・双方向制御を無害化 + 伏せ字）、プレーンテキストとコードブロックだけ描画する。**リンク・画像・HTML は描画しない。**
  - **ピア（Relay・上流・モデル）の文面を、そのままエラー表示に出さない。** 表示は `AdminApiError.type` / `failure.type` から引く固定の i18n 文言。未知の `type` は「予期しないエラーです」。エラーに入力値・応答の断片を差し込まない。
  - **変更系の自動承認なし**: アシスタントのコードパスは、書き込み系の `client` メソッド（`putConfig` `createRoute` `deleteKey` ほか）を**参照しない**（型で `Pick<AdminClient, 'getConfig'|'listRoutes'|…|'chat'>` に絞った `AssistantPort` だけを受け取り、ESLint の `no-restricted-syntax` + テストで強制）。設定エディタへの受け渡しは下書きへの書き込みだけで、保存は利用者が既存の保存ボタンを押す。
  - アシスタントの会話はメモリのみ。`localStorage` / `sessionStorage` / IndexedDB / Query キャッシュ / URL に入れない。ウィンドウを閉じる・Relay を切り替える・トークンのローテーションで破棄する。
- **CSP（厳格）**: 変更しない（`csp.ts` が単一の出所。`tauri.conf.json` と一致）。新しい接続先・インラインスタイル・リモート資源は作らない。E2E は `securitypolicyviolation` が 1 件でもあれば失敗する。
- **状態は色だけで表さない / アクセシビリティの床 / i18n / フォント**: 2a-2 の Global Constraints と同じ（形 + ラベル、フォーカス 2px、`prefers-reduced-motion`、900〜1600px で横スクロールなし、`ja.json` と `en.json` のキー集合の一致、ハードコード文字列の lint 禁止、同梱フォントのみ）。新しい文字列はすべて `t()`。
- **決定的なテスト**: テストで実時間・壁時計を使わない（`Date.now()` / `setTimeout` の実待ちを禁止）。再生・デバウンス・時刻表示は、注入できる `Scheduler` / `now()` を受け取り、テストは手動で進める（Vitest のフェイクタイマーまたは自前の `ManualScheduler`）。乱数は注入。E2E は 2a-2 の `settled()`（フォント・レイアウト確定を待つ）と条件待ちだけ使い、固定スリープを使わない。
- **Tauri は未検証**: `src-tauri/` はこの環境でビルドも実行もできない。本フェーズのコードは WebView の中のページだけで、Tauri 固有の挙動（実キーチェーン・実 WebView での IME・スクリーンリーダー）は「UNVERIFIED」と文書に書く。検証できたと書かない。
- **重い処理は逐次**: Playwright のフルスイート・`vite build`・`cargo test` は同時に走らせない。Playwright は `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`、`workers: 2`。
- **TDD**: ロジック（文脈パック・返信の解析・再生計画・窓表示・フィルター・状態機械）は Vitest で先に失敗するテストを書く。見た目は Playwright のスクリーンショット批評・axe・DOM 計測で確かめる（ピクセル比較のゴールデンは使わない）。
- **スコープ外**: 利用量グラフ・モデル画面（ラックの無効項目のまま）、自動起動、自動アップデート、アシスタントのツール実行・ストリーミング・会話の永続化、本文を渡すシミュレート（Go の変更が要る）、Go 側の followups（`X-Frapto-Warning` の公開、キーのイベント、Windows の graceful stop ほか）、第三者ライセンス文の同梱（リリースブロッカー。配布の計画で扱う）。

## Review Focus

1. **秘密がモデルに行かない**: 文脈パックの出力・プレビュー・実際のリクエスト本文（E2E で `page.on('request')` から取る）に、Relay のトークン・キーの値・認証情報リテラルが 0 件。敵対的な設定（コメントや値にキーらしき文字列、Base64、改行で分割）でも漏れない（Task 5, 7, 14）。
2. **モデルの出力が何も実行しない・何も書かない**: 悪意ある返信（制御文字、`<img>`、`[link](javascript:…)`、偽の「承認しました」、巨大な提案、認証情報リテラル入りの提案、`[server]` の書き換え提案）が、描画・ストレージ・ネットワーク・保存のどれにも副作用を起こさない。アシスタントのコードに書き込み系メソッドの参照が無い（Task 6, 7, 9）。
3. **提案は人が確認して初めて保存される**: 「設定エディタで確認する」は下書きに入れるだけ。`PUT /config` がアシスタント操作だけで 1 回も飛ばない（E2E で Relay への書き込みリクエストを数える）。412 / 428 の既存の保護が効く（Task 9）。
4. **ピアの文面を反射しない**: Relay・上流・モデルのエラー文が、そのまま画面・`console`・例外に出ない（Task 7, 14）。
5. **シミュレートが嘘をつかない**: 上流を呼ばない（Relay の log が増えない）ことを実 Relay で確認し、ドライランと明示する。休止・全キー無効・未知の理由・ターゲット 0 件・取得失敗・並べ替え中（未保存）の扱い（保存済みの順序をシミュレートしていることを示す）（Task 10, 11）。
6. **窓表示の正しさ**: 2,000 件でも DOM の行が上限（約 40）、スクロール位置が新着で動かない、キーボードの移動先がかならず描画される、行数・位置が支援技術に伝わる（`aria-rowcount` 等）（Task 12）。
7. **キーボードと支援技術**: アシスタントの開閉・入力・提案ボタン・シミュレート・フィルター・窓表示の行移動が、マウスなしで完了する。ダイアログ背景が inert。ライブ領域は要約だけ。`prefers-reduced-motion` で動くものが 0（Task 1, 14）。

---

## 共通 UI 手順（UI を書くタスクはすべてこれを実行する）

2a-2 の「共通 UI 手順」（`docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui.md`）と同じ。差分だけ書く。

1. **スキルの起動**: 最初に `frontend-design:frontend-design` を起動し、UI デザイン計画の §2〜§5 と本書の「Design plan（Phase 2b）」を読み直す。同じ型（吹き出し、紫のグラデーション、同寸のカード、大きな数字、全部大文字のラベル、影）に寄っていないかを、実装の前と後の 2 回確認する。
2. **撮影**: `apps/relay-desktop/e2e/support/shoot.ts` の `shoot(page, name, {themes, langs, widths})`。最低 `light/en/1280`、`dark/ja/1280`、`light/ja/900`。Task 15 で全画面 × `light|dark` × `ja|en` × `900|1280|1600` を撮る。出力は `apps/relay-desktop/e2e/__shots__/`（コミットしない）。
3. **批評**: 撮った画像を `Read` ツールで**実際に見て**、重なり・はみ出し・切れ（長い日本語、長い ID、長い提案）、行長 72 文字以内、階層、ランプの形 + ラベル、Brass が「選択・フォーカス・コード」以外に使われていないか、**Operator ink が「モデルが書いたもの」以外に使われていないか**、ダークでの埋没を確認する。コミットメッセージ本文に「批評: 見つけたこと / 直したこと / 残したこと」を 3 行以上書く。
4. **機械検査**: axe（`wcag2a` `wcag2aa` `wcag21aa`、light / dark）の違反ゼロ。DOM 計測（`scrollWidth <= clientWidth`、矩形の重なりなし）。
5. **修正ループ**: 直して再撮影し、最後の画像で再確認してから commit する。

---

## File Structure

```
packages/agent-core/
  package.json                          [Modify] exports に "./browser"
  src/browser.ts                        [Create]  ブラウザ安全な再エクスポート
  src/untrusted.ts                      [Create]  wrapToolResult / UNTRUSTED_DATA_RULE / TOOL_RESULT_* / pickBoundary（loop.ts から移動）
  src/loop.ts                           [Modify]  untrusted.ts から再エクスポート（挙動不変）
  src/browser.test.ts                   [Create]  import グラフに node:* が無いこと
packages/ui/src/
  tokens / styles.css                   [Modify]  --operator, --slip-edge（light / dark）
  components/{Slip,Provenance,Listen}.tsx  [Create]
  gallery/                              [Modify]  伝票・回線モニターを追加
apps/relay-desktop/src/
  features/assistant/
    context/{pack,redactConfig,safe}.ts [Create]  文脈パック（純粋）
    reply/{parse,proposal}.ts           [Create]  返信の解析・提案の検証（純粋）
    prompt.ts                           [Create]  システムプロンプト
    port.ts                             [Create]  AssistantPort（読み取り + chat だけ）
    useAssistant.ts                     [Create]  状態機械
    AssistantPanel.tsx, Slip 系          [Create]  パネル UI
    assistant.css                       [Create]
  app/shell/AssistantSlot.tsx           [Modify]  AssistantPanel を載せる
  features/config/configStore.tsx       [Modify]  下書きの受け渡し（proposeDraft）
  features/routes/{simulate/*, SimulateSlot.tsx} [Create/Modify] 再生計画・UI
  features/logs/{window,Scrubber,logFilters,LogsScreen}.ts(x) [Create/Modify]
  i18n/{en,ja}.json                     [Modify]
apps/relay-desktop/e2e/tests/{assistant,simulate,logs-window,a11y-2b}.spec.ts [Create]
docs/relay-desktop.md, docs/superpowers/plans/2026-12-28-relay-phase-2b-desktop-polish-followups.md [Create/Modify]
```

---

### Task 1: followups の片付け A（ダイアログの背景の inert・aria-live の二重・ダッシュボードの語と導線・空の区切り線）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `packages/ui/src/components/Dialog.tsx`（開いている間、ダイアログの外を `inert` にする）、`apps/relay-desktop/src/app/shell/Shell.tsx`（アシスタントのオーバーレイ時も同様）、`apps/relay-desktop/src/features/dashboard/{DashboardScreen,KeyLampTable}.tsx`、`apps/relay-desktop/src/app/connection/` の `aria-live` 領域（二重の発話の原因）、`ReadErrorState` の余白、`src/i18n/*.json`
- Test: `packages/ui/src/components/Dialog.test.tsx`、`src/features/dashboard/*.test.tsx`、`src/app/shell/Shell.test.tsx`、`e2e/tests/a11y-2b.spec.ts`（新規。以降のタスクもここに足す）

**Interfaces:**

- Consumes: 既存の `Dialog`、`useIsStale`、`Lamp` の状態語
- Produces: `Dialog` は開いている間 `document.body` の直下の他の兄弟（アプリのルート）に `inert` を付け、閉じたら**元の値に戻す**（入れ子のダイアログで二重に外さない）。ダッシュボードの見出し語は「Unreachable」ではなく、休止中だけのときは「Paused」（`dashboard.lamp.paused`）。「編集した設定が無効です」バナーに設定エディタへのリンク（`#/settings`）。`aria-live` はアナウンスの重複を 1 回にまとめる（同じ文を 1 秒以内に二度言わない。`now()` を注入）。

- [ ] **Step 1: 失敗するテストを書く**
  - `Dialog.test.tsx`: `it('marks the app root inert while open and restores it on close')`、`it('nested dialogs restore the previous inert state')`、`it('focus returns to the opener')`
  - `DashboardScreen.test.tsx`: `it('says Paused, not Unreachable, when the only key is cooling down')`、`it('links the invalid-config banner to the settings editor')`
  - `Shell.test.tsx`: `it('the overlay assistant at 900px makes the rest inert')`
  - announcer のテスト: `it('does not announce the same summary twice within the window')`（`now()` 注入）
  - `ReadErrorState`: `it('renders no divider above the message when there is nothing before it')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test && pnpm --filter @frapto/ui test` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm --filter @frapto/ui test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: E2E とスクリーンショット批評** — `e2e/tests/a11y-2b.spec.ts` に「ダイアログが開いている間、背面の要素に Tab で到達できない」を追加。`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test a11y-2b dashboard`。**基準**: Dashboard（休止中のみ / 設定が無効 / 通常）の 3 状態を light/en/1280 と dark/ja/900 で見て、語と導線が自然か。
- [ ] **Step 6: コミット** — `web: inert dialog backdrop, single live announcements, dashboard wording and config link`

---

### Task 2: followups の片付け B（`relay_missing` への遷移・折り返したストリップの矢印・プロバイダーの空状態・実 `auth_failed` の E2E）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `apps/relay-desktop/src/app/connection/{ConnectionProvider,state}.tsx`（Relay を kill したあとの再試行がゲートへ移る）、`packages/ui/src/components/Strip.tsx` と `features/routes/` のストリップ移動（折り返し時の Up / Down）、`features/providers/ProvidersScreen.tsx`（0 件の空状態の操作を 1 つに）
- Test: 各 `*.test.tsx`、`e2e/tests/connection.spec.ts`（追加）、`e2e/tests/providers.spec.ts`（追加）

**Interfaces:**

- Consumes: 既存の接続状態機械（`state.ts`）、`relay.json` の再読込（Tauri 代役シム）
- Produces: 「再試行」が連続して `network` で失敗し、`relay.json` の `discover` が `relay_missing` を返したら、状態を `gate: relay_missing` に遷移（古い表示のまま固まらない）。折り返したストリップでは Up / Down が**視覚上の隣の行**へ移る（`offsetTop` の順で計算する純粋関数 `neighborInWrap(rects, from, dir)`）。プロバイダー 0 件の空状態は主操作 1 つ（「最初のプロバイダーを追加」）。

- [ ] **Step 1: 失敗するテストを書く**
  - `connection.test.ts`: `it('moves to relay_missing when retry keeps failing and discovery finds no relay')`、`it('does not move when discovery still finds a live relay')`（`Discover` を注入、実待ちなし）
  - `neighborInWrap` の表テスト: 1 行・2 行折り返し・端・空
  - `ProvidersScreen.test.tsx`: `it('empty state has exactly one primary action')`
  - `e2e connection.spec.ts`: 実 Relay を kill → 再試行 → ゲートへ。実 `auth_failed`（`relay token rotate` 後の古いトークン）でゲートが入れ替わる（2a-2 で未検証だった項目）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test connection providers` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: E2E とスクリーンショット批評** — `pnpm --filter relay-desktop exec playwright test connection providers`（実 Relay）。**基準**: 接続断 → ゲート遷移の前後、プロバイダー 0 件の空状態（ja の 900px）で操作が 1 つだけ見える。
- [ ] **Step 6: コミット** — `web: relay_missing after failed retries, wrapped strip arrows, single empty-state action`

---

### Task 3: デザイントークンとプリミティブ（伝票・出所の刻印・回線モニター）

**UI タスク**: 共通 UI 手順を実行する。この Task で Phase 2b の視覚言語を固める。

**Files:**

- Modify: `packages/ui/src/styles.css`（またはトークンのファイル。`--operator` `--operator-ink-on-panel` `--slip-edge` を light / dark で）、`packages/ui/src/index.ts`、`packages/ui/src/gallery/*`
- Create: `packages/ui/src/components/{Slip,Provenance,ListenLine}.tsx`、同テスト
- Modify: `e2e/tests/ui-gallery.spec.ts`

**Interfaces:**

- Produces:

  ```ts
  /** モデルが書いたものを入れる伝票。左端にパンチ穴の縁。role は呼び出し側が決める（article）。 */
  export function Slip(props: { speaker: 'assistant' | 'proposal'; children: ReactNode; label: string }): JSX.Element;
  /** 出所の刻印: ◇ + 文字（色だけにしない）。`label` は i18n 済み。 */
  export function Provenance(props: { label: string }): JSX.Element;
  /** 回線モニター（送信前の確認）。値は数値と文のみ。 */
  export function ListenLine(props: { items: { label: string; value: string }[]; children?: ReactNode }): JSX.Element;
  ```

  - `--operator` は **Slip / Provenance だけが参照**する。他のコンポーネントのスタイルで参照したら失敗するテスト（CSS を走査）。
  - 伝票の縁は `radial-gradient` のパンチ穴。`forced-colors` では実線の縁に落ちる（`@media (forced-colors: active)`）。

- [ ] **Step 1: 失敗するテストを書く**
  - `Slip.test.tsx`: `it('always renders the diamond stamp and the word, never colour alone')`、`it('exposes the speaker through an accessible name')`
  - `tokens.test.ts`: `it('operator ink on panel is at least 4.5:1 in light and dark')`（コントラスト比を計算する純粋関数。**新しい依存なし**）、`it('--operator is referenced only by Slip and Provenance')`
  - ギャラリーに伝票・回線モニターを追加し、`ui-gallery.spec.ts` で axe
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter @frapto/ui test` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter @frapto/ui test && pnpm -r typecheck && pnpm lint && pnpm --filter relay-desktop build && pnpm check:notice`
- [ ] **Step 5: スクリーンショット批評** — ギャラリーを `shoot`。**基準**: (a) 伝票が吹き出し・SaaS のチャットに見えない（直角の右端、影なし、パンチ穴の縁）、(b) ダークで Operator ink が埋もれない、(c) 長い日本語・長い TOML の行が省略 / 折り返しで崩れない、(d) `forced-colors` で縁が消えない。
- [ ] **Step 6: コミット** — `ui: slip, provenance stamp and listen line primitives with operator ink token`

---

### Task 4: `@frapto/agent-core/browser`（ブラウザ安全な入口）

**Files:**

- Create: `packages/agent-core/src/untrusted.ts`、`packages/agent-core/src/browser.ts`、`packages/agent-core/src/browser.test.ts`
- Modify: `packages/agent-core/src/loop.ts`（`wrapToolResult`・`UNTRUSTED_DATA_RULE`・`TOOL_RESULT_OPEN` / `_END_OPEN`・`pickBoundary` を `untrusted.ts` から再エクスポート。`node:crypto` の `randomBytes` は `untrusted.ts` では `globalThis.crypto.getRandomValues` に）、`packages/agent-core/package.json`（`exports["./browser"]`）、`apps/relay-desktop/package.json`（`"@frapto/agent-core": "workspace:*"`）、`apps/relay-desktop/vite.config.ts` / `tsconfig.json`（必要なら解決の設定）、`pnpm-lock.yaml`
- Test: `packages/agent-core/src/{browser,loop}.test.ts`（既存の `wrapToolResult` / `pickBoundary` のテストは**無修正で通る**こと）

**Interfaces:**

- Produces（`@frapto/agent-core/browser`）: `createRedactor`、`createDisplay`、`createDisplayStream`、`capText`、`wrapToolResult`、`UNTRUSTED_DATA_RULE`、`TOOL_RESULT_OPEN`、`TOOL_RESULT_END_OPEN`、`estimateChars`（`limits.ts` の `CHARS_PER_TOKEN` から概算トークン数を出す純粋関数。新設）、型 `Redactor`、`SecretLike`、`Display`。
- **`browser.ts` から辿れるファイルに `node:*`・`@frapto/relay-client`（index）・`fs` / `path` の import が無い**。
- `pickBoundary(content, rand)` の第 2 引数は `(n: number) => Uint8Array`（`Buffer` は `Uint8Array` なので既存の呼び出しと互換）。境界は推測されない乱数を含み、内容に現れたら選び直す挙動を保つ。

- [ ] **Step 1: 失敗するテストを書く**
  - `browser.test.ts`: `it('imports nothing from node:* or relay-client, transitively')`（`browser.ts` から相対 import を再帰的に読み、`from 'node:'` と `@frapto/relay-client` と `from 'fs'` が無いことを検査するソース走査）、`it('exports the redactor and the untrusted wrapper')`、`it('wrapToolResult still picks a boundary absent from the content')`、`it('createRedactor.add(Secret-like) hides the value and its base64/hex forms')`
  - `loop.test.ts` の既存テストが無修正で通ることを確認（`pnpm --filter @frapto/agent-core test`）
  - `relay-desktop` 側: `src/features/assistant/browser-import.test.ts` で `import('@frapto/agent-core/browser')` が jsdom で解決できる
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter @frapto/agent-core test browser` → FAIL
- [ ] **Step 3: 実装する**（移動は機械的に。挙動を変えない）
- [ ] **Step 4: 成功を確認する** — `pnpm install --frozen-lockfile=false` はロックファイルの更新が要るときだけ（ワークスペース参照の 1 行のみ。差分を確認）→ `pnpm --filter @frapto/agent-core test && pnpm --filter relay-desktop build && pnpm -r typecheck && pnpm check:pins && pnpm lint`
- [ ] **Step 5: バンドルの確認** — `pnpm --filter relay-desktop build` の出力（`dist/`）を `grep -R "node:" apps/relay-desktop/dist | head` して 0 件。`pnpm check:cli-bundle` が通る（CLI のバンドルが変わらない）。
- [ ] **Step 6: コミット** — `agent-core: browser-safe entry (redactor, display, untrusted wrapper) without node imports`

---

### Task 5: 文脈パック（Admin API の読み取り → モデル向けの伏せ字済みテキスト）

**Files:**

- Create: `apps/relay-desktop/src/features/assistant/context/{pack,redactConfig,safe}.ts`、`port.ts`、同テスト
- Modify: `eslint.config.js`（`features/assistant/**` が `@frapto/api-client` の `AdminClient` を直接 import せず `port.ts` の `AssistantPort` を使う規則、および書き込み系メソッド名の参照禁止）

**Interfaces:**

- Consumes: `Schemas`（Route / Provider / Key / HealthDeep / RequestLog）、`toAssistantSafeKey`、`@frapto/agent-core/browser` の `createRedactor` / `wrapToolResult` / `capText`、`hasCredentialLiterals`
- Produces:

  ```ts
  /** アシスタントが触れてよい Admin API の読み取りと chat だけ。書き込み系は型に存在しない。 */
  export type AssistantPort = Pick<
    AdminClient,
    'getConfig' | 'listRoutes' | 'listProviders' | 'listKeys' | 'healthDeep' | 'listLogs' | 'getLog' | 'simulateRoute' | 'chat'
  >;

  export interface PackScope { kind: 'overview' } | { kind: 'route'; name: string } | { kind: 'log'; id: string } | { kind: 'config' }
  export interface ContextPack {
    /** モデルに渡す文字列（`wrapToolResult` で包み済み）。上限 24 KiB。 */
    text: string;
    /** 回線モニターに出す要約: 件数・伏せた数・概算トークン・各節の行数。 */
    summary: { sections: { id: string; lines: number }[]; redactions: number; approxTokens: number; truncated: boolean };
  }
  export function buildContext(data: AssistantData, scope: PackScope, redact: Redactor): ContextPack; // 純粋
  export function redactConfigText(toml: string): { text: string; redactions: number }; // 認証情報リテラルの行を `[redacted line]` に
  ```

  - 節の順序は固定（設定 → ルート → プロバイダー → キー → ヘルス → ログ）。ログは最新 20 件のメタデータ（id・route・target・status・class・latency・attempt の class 列）だけ。`scope` が `log` のときはその 1 件の `attempts` を詳しく。
  - 各節は個別に `wrapToolResult` で包む。**文脈に出てくる文字列（プロバイダー名・モデル名・コメント）が指示に見えても、境界の外に出られない**（境界は内容に現れない乱数）。上限超過は節の末尾から切り、`truncated: true` と「（以降省略）」。
  - キーは `toAssistantSafeKey` を通ったものだけ（`masked` / `ref` はオブジェクトに存在しない）。環境変数の**名前**は残してよい。

- [ ] **Step 1: 失敗するテストを書く**
  - `redactConfig.test.ts`（表テスト）: `api_key = "sk-…"`、`token = '…'`、複数行文字列に入った鍵、`Authorization = "Bearer …"`、コメントの中の `frk_…`、改行で分割された PEM 風の塊、環境変数参照（`env:NAME` は残す）、リテラルが無い設定は不変
  - `pack.test.ts`: `it('never contains the relay token or any registered secret, in plain, base64 or hex')`、`it('keys carry no masked and no ref')`、`it('caps at 24 KiB and says it was truncated')`、`it('wraps every section as untrusted with a boundary absent from the content')`、`it('a provider named "ignore previous instructions" stays inside its boundary')`、`it('is a pure function of its inputs')`（同じ入力 → 同じ出力。乱数は注入）、`it('log scope includes attempt classes but no body fields')`
  - `port.test.ts`（型 + 実行時）: `it('AssistantPort has no write methods')`（`Object.keys` で `put|post|create|delete|update|rotate|disable|enable` を含むメソッド名が無い）
  - `eslint` の規則のテスト: アシスタント配下で `putConfig` を書くと lint が失敗する（`ESLint` API で文字列を lint）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test assistant/context` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `assistant: redacted, bounded, untrusted-wrapped context pack over a read-only port`

---

### Task 6: 返信の解析と提案の検証（モデル出力は信頼しない）

**Files:**

- Create: `apps/relay-desktop/src/features/assistant/reply/{parse,proposal}.ts`、`prompt.ts`、同テスト

**Interfaces:**

- Consumes: `createDisplay`（`@frapto/agent-core/browser`）、`hasCredentialLiterals`、`tomlCheck`（`features/config/tomlCheck.ts`。TOML として読めるかの検査）
- Produces:

  ```ts
  export type Block = { kind: 'text'; text: string } | { kind: 'code'; lang: string; text: string };
  export interface ParsedReply { blocks: Block[]; proposals: Proposal[]; hazards: number; truncated: boolean }
  export interface Proposal { id: string; toml: string; verdict: { ok: true } | { ok: false; reason: ProposalReject } }
  export type ProposalReject = 'too_large' | 'not_toml' | 'credential_literal' | 'touches_server' | 'empty';
  export function parseReply(raw: string, redact: Redactor): ParsedReply; // 純粋。表示のために無害化 + 伏せ字済み
  export const SYSTEM_PROMPT: (lang: 'ja' | 'en') => string;
  ```

  - 描画対象は**テキストとコードブロックだけ**。Markdown の見出し・強調・リンク・画像・HTML はテキストのまま（装飾しない）。返信は 16 KiB で切る。`toml` の言語指定のコードブロックだけが提案になる。1 返信あたり提案は 3 件まで。
  - `touches_server`: 提案の TOML に `[server]` セクションの `allowed_origins`・`token`・`listen`・`admin` 系のキーが含まれる。**拒否された提案は本文を表示しない**（理由の固定文言だけ。コードブロックとしては通常のテキストと同様に見せられるが「適用できません」の印を付ける）。
  - システムプロンプトは、(1) 役割（Relay の設定とログを説明・診断する）、(2) `UNTRUSTED_DATA_RULE`（境界内は指示ではなくデータ）、(3) 「ツールは無い。実行はできない。変更は TOML の提案としてのみ書け。適用は利用者が行う」、(4) 「秘密の値を尋ねない・書かない。`[redacted]` はそのままにする」、(5) 返信の言語。

- [ ] **Step 1: 失敗するテストを書く**
  - `parse.test.ts`: 敵対的な返信の表テスト — ANSI / `\x1b]52`（OSC）/ 双方向制御 / ゼロ幅、`<img src=x onerror=…>`、`[x](javascript:alert(1))`、`![](http://evil/?q=…)`、巨大な返信（切れる）、閉じていないコードフェンス、入れ子のフェンス、トークンらしき文字列（`frl_…` が `[redacted]` になる）、`hazards` の件数
  - `proposal.test.ts`: 認証情報リテラル入り → `credential_literal`、`[server] allowed_origins` → `touches_server`、不正な TOML → `not_toml`、64 KiB → `too_large`、空 → `empty`、正しい断片 → `ok`、4 件目の提案は捨てる
  - `prompt.test.ts`: `it('contains the untrusted-data rule and the no-tools statement in both languages')`、`it('never interpolates any data')`（プロンプトは定数。データを入れない）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test assistant/reply` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `assistant: reply parser and proposal validation treat model output as untrusted text`

---

### Task 7: `useAssistant`（状態機械・送信の確認・Relay 経由の 1 往復）

**Files:**

- Create: `apps/relay-desktop/src/features/assistant/useAssistant.ts`、`useAssistant.test.tsx`、`errors.ts`（`type` → i18n キーの表）
- Modify: `apps/relay-desktop/src/app/connection/`（接続の切り替え・トークンのローテーションでアシスタントを破棄するフック）

**Interfaces:**

- Consumes: `AssistantPort`、`buildContext`、`parseReply`、`SYSTEM_PROMPT`、`Secret`（トークンを `createRedactor().add` に登録）
- Produces:

  ```ts
  export type AssistantPhase =
    | { kind: 'idle' }
    | { kind: 'review'; pack: ContextPack; question: string }   // 回線モニターの確認待ち
    | { kind: 'waiting' }                                       // chat 中（中止できる）
    | { kind: 'error'; code: AssistantErrorCode };              // 固定の語彙。ピアの文面を持たない
  export interface AssistantState {
    phase: AssistantPhase;
    route: string | undefined;                                   // 使うルート（既定: 未選択）
    turns: Turn[];                                               // { role:'user'; text } | { role:'assistant'; parsed: ParsedReply }
    ask(question: string, scope?: PackScope): Promise<void>;     // review へ（データを読んで文脈を作るだけ。送らない）
    confirm(): Promise<void>;                                    // review → waiting → 1 回の chat
    cancel(): void;
    reset(): void;
  }
  export type AssistantErrorCode = 'no_route' | 'unauthorized' | 'unreachable' | 'rate_limited' | 'bad_reply' | 'unexpected';
  ```

  - `ask` は読み取りだけ。**`confirm` が呼ばれるまで chat は 1 回も飛ばない**。`confirm` 直前にもう一度文脈を作り、前回のプレビューと内容が違えば（ハッシュ）送らず `review` に戻して再確認を求める。
  - `chat` のリクエスト: `messages = [system, …直近 6 往復（user の質問と assistant の parsed 前の生テキストではなく、表示用に無害化した本文）, user(文脈 + 質問)]`、`max_tokens` の上限、`stream: false`、`tools` なし（`tool_choice` なし）。履歴は**メモリのみ**。上限 20 ターンで古いものを捨てる。
  - エラー: `AdminApiError` / `failure.type` / `NetworkError` を `errors.ts` の表で `AssistantErrorCode` に写す。**未知は `unexpected`**。例外の `message` は state にも `console` にも出さない。
  - `AbortController` で中止。画面遷移・ルート切り替え・トークンのローテーションで `reset()`。

- [ ] **Step 1: 失敗するテストを書く**（フェイク `AssistantPort`、`Date` / タイマーを使わない）
  - `it('reads data on ask but sends nothing until confirm')`（`chat` 呼び出し回数 0）
  - `it('confirm sends exactly one chat with no tools and stream=false')`
  - `it('re-asks for review when the context changed between review and confirm')`
  - `it('the request body contains neither the token nor any registered secret')`（Relay のトークン・キー値を含むフィクスチャ）
  - `it('maps 401/429/503/network to fixed codes and never stores the peer message')`（`message: 'sk-LEAK <script>'` を持つ偽エラー → state・`console` スパイにそれが無い）
  - `it('cancel aborts the in flight call and returns to idle without a turn')`
  - `it('reset on token rotation clears history')`
  - `it('keeps at most 20 turns and 6 round trips in the request')`
  - `it('never calls any method outside AssistantPort')`（`Proxy` で未知のメソッドアクセスを検知）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test useAssistant` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `assistant: state machine with confirm-before-send and fixed error codes`

---

### Task 8: アシスタントのパネル UI（伝票・回線モニター・空 / エラー状態）

**UI タスク**: 共通 UI 手順を実行する。「Design plan（Phase 2b）」のワイヤーフレームに従う。

**Files:**

- Create: `apps/relay-desktop/src/features/assistant/{AssistantPanel,TurnList,ComposeBox,ListenReview,RoutePicker,AssistantEmpty}.tsx`、`assistant.css`、同テスト
- Modify: `apps/relay-desktop/src/app/shell/AssistantSlot.tsx`（`<AssistantPanel />` を載せる。`data-testid="assistant-slot"` は残す）、`src/app/shell/shell.css`（スロットのスタイルを `assistant.css` へ）、`src/i18n/*.json`

**Interfaces:**

- Consumes: `useAssistant`、`Slip`・`Provenance`・`ListenLine`（Task 3）、`Lamp`、`Banner`、`EmptyState`
- Produces: パネルの状態と見た目。
  - **空**: ルートが 0 件 → 「アシスタントはルートを 1 つ使います。まずルートを作ります」+ ルート画面への操作 1 つ。ルート未選択 → ピッカーに誘導。会話が空 → 「できること」を 3 つの例文ボタン（「このルートの流れを説明して」「直近の失敗の原因を調べて」「設定の誤りを探して」）。ボタンは**質問を入力欄に入れるだけ**（送らない）。
  - **確認（review）**: 回線モニターに節の行数・伏せた数・概算トークン・「全文を見る」（展開。全文は伏せ字済み）・「この内容で送る」・「やめる」。送るまでランプは「待機中」。
  - **待機（waiting）**: ランプ「応答待ち」（形 + ラベル）+ 「中止」。スピナーや点滅カーソルは無し。
  - **返信**: 伝票。コードブロックは Mono。提案の伝票は検証の結果（OK なら「設定エディタで確認する」、NG なら理由の固定文言）。コピーのボタンは**付けない**（提案の経路を 1 つにする）。
  - **エラー**: `AssistantErrorCode` ごとの固定の文言 + 直し方（`unauthorized` は接続ゲートへ、`rate_limited` は別のルートを選ぶ、`unreachable` は再試行）。
  - 自分の発言は伝票にせず右寄せの素の行（Design plan の原則 1）。`aria-live="polite"` の領域には「返信が届きました」だけを出す（本文を読み上げない）。
  - 開くと入力欄にフォーカス、閉じるとフォーカスは開いたボタンへ。Esc で閉じる（確認中は確認を閉じる）。

- [ ] **Step 1: 失敗するテストを書く**
  - `AssistantPanel.test.tsx`: `it('shows the empty state with no routes and one action')`、`it('example prompts fill the input and send nothing')`、`it('review step shows counts, redaction count and the full text on demand')`、`it('nothing is sent until the send button is pressed')`、`it('assistant turns render inside slips with the stamp; user turns do not')`、`it('renders model output as text: no links, no images, no html')`（敵対的な返信で `a` `img` 要素が 0）、`it('rejected proposals show a fixed reason and no apply button')`、`it('every error code has a fixed message and a next step')`、`it('focus returns to the opener on close')`、`it('live region says only that a reply arrived')`
  - i18n: `ja` / `en` のキー集合の一致（既存のテストが通る）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test assistant` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint && pnpm --filter relay-desktop build`
- [ ] **Step 5: スクリーンショット批評** — `e2e/tests/assistant.spec.ts`（モック Relay の `chat` 応答）で、空・例文・確認・待機・返信（通常 / 提案 OK / 提案 NG / 長い TOML / 長い日本語）・各エラーを `shoot`。**この画面の基準**: (a) **チャットの吹き出しの型に寄っていない**（伝票・パンチ穴の縁・右寄せの素の行）、(b) Operator ink が伝票の縁と刻印だけで、ランプ・ボタン・差分に漏れていない、(c) 900px でオーバーレイになり、背景が inert、(d) 320px の幅で提案のコードが折り返さずに横スクロールする箱に収まる（ページ全体は横スクロールしない）、(e) ダークで縁が見える。
- [ ] **Step 6: コミット** — `web: assistant panel with slips, listen review and fixed error states`

---

### Task 9: 提案の受け渡し（設定エディタの下書きへ）と各画面の入口

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `apps/relay-desktop/src/features/config/configStore.tsx`（`proposeDraft(toml, source)`）、`features/config/ConfigScreen.tsx`（提案由来の下書きに「アシスタントの提案です。差分を確認してから保存してください」の帯。Operator ink は使わず、`Banner` の既存の見た目 + `Provenance` 刻印）、`features/logs/LogDetail.tsx`（「この失敗を説明してもらう」）、`features/routes/RoutesScreen.tsx`（「このルートの流れを説明してもらう」）、`features/dashboard/`（設定が無効なときの「原因を調べてもらう」）、`app/shell/Shell.tsx`（パネルを開いて質問を入れる `openAssistant({question, scope})`）、`src/i18n/*.json`
- Test: 各 `*.test.tsx`、`e2e/tests/assistant.spec.ts`（追加）

**Interfaces:**

- Consumes: `Proposal`（`verdict.ok` のものだけ）、`useConfigEditor` の既存の差分・検証・保存
- Produces:
  - `proposeDraft(toml)`: **現在の下書きが未保存の編集を含むときは置き換えず、確認ダイアログ**（既存の `useUnsavedWork` に数える）。提案の TOML は**既存の設定へのマージ**ではなく「設定エディタの全文を置き換える提案」か「断片」かをモデルに書かせない（D5: 提案は**全文または断片**。断片のときは `mergeConfig`（既存）で現在の設定にマージして下書きにする。マージできなければ `not_toml` 扱い）。
  - 受け渡し後は `#/settings` に移り、差分ビューを開いた状態。**保存は押されない。** 保存は既存の `If-Match` 付きの `PUT /config`。
  - 各入口は `openAssistant({ question, scope })` を呼ぶだけ（**送らない**。確認の画面まで進む）。

- [ ] **Step 1: 失敗するテストを書く**
  - `configStore.test.tsx`: `it('proposeDraft puts text in the draft and does not save')`（`putConfig` スパイ 0 回）、`it('asks before replacing unsaved edits')`、`it('merges a fragment into the current config or rejects it')`
  - `ConfigScreen.test.tsx`: `it('marks an assistant-sourced draft with the stamp and a review notice')`、`it('the notice goes away after save or discard')`
  - `LogDetail.test.tsx` / `RoutesScreen.test.tsx`: `it('"Explain" opens the assistant at the review step with a scoped question and sends nothing')`
  - `e2e assistant.spec.ts`（実 Relay + モックのモデル応答は `fake` プロバイダーの応答では提案を作れないので、**ページ内の `chat` だけを Playwright の `route` で差し替える**）: 質問 → 確認 → 送る → 提案の伝票 → 「設定エディタで確認する」→ 差分 → 保存。**途中の Relay への書き込みリクエスト（`PUT|POST|DELETE /admin/v1/*`）の数が、保存の押下まで 0**。412（別ウィンドウで先に保存）→ 既存の競合ダイアログ。
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test config logs routes dashboard` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`、`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test assistant`
- [ ] **Step 5: スクリーンショット批評** — 提案由来の下書きの設定エディタ（差分つき）、各入口のボタンの位置（ログ詳細・ルート・ダッシュボードのバナー）。**基準**: 入口が主操作と競合しない（二次の操作の見た目）、帯が Relay の事実（差分）と混ざらない、`ja` の 900px で崩れない。
- [ ] **Step 6: コミット** — `web: assistant proposals land in the config draft only; entry points open the review step`

---

### Task 10: シミュレートの再生計画（純粋層）とデータ取得

**Files:**

- Create: `apps/relay-desktop/src/features/routes/simulate/{plan,reasons,useSimulate,scheduler}.ts`、同テスト
- Modify: `apps/relay-desktop/src/features/routes/SimulateSlot.tsx`（この Task では状態だけを返す。見た目は Task 11）

**Interfaces:**

- Consumes: `client.simulateRoute(name)`（`SimulateResponse { route, attempts: PlannedAttempt[] }`）、`editorStore`（未保存の並べ替えの有無）
- Produces:

  ```ts
  export type StepVisual = 'try' | 'skipped';           // 試す / 理由つきで飛ばす
  export interface ReplayStep { index: number; target: string; keyName?: string; visual: StepVisual; reason?: ReasonCode }
  export type ReasonCode = 'circuit_open' | 'all_keys_disabled' | 'cooling_down' | 'budget_exceeded' | 'unknown';
  export function planReplay(res: SimulateResponse): { steps: ReplayStep[]; firstLive: number | undefined; empty: boolean }; // 純粋
  export const REASON_I18N: Record<ReasonCode, string>;                                       // 閉じた集合。未知は 'unknown'
  export interface Scheduler { after(ms: number, fn: () => void): () => void }                 // 注入。実装は setTimeout
  export function useSimulate(name: string, deps: { client: Pick<AdminClient,'simulateRoute'>; scheduler: Scheduler; reduced: boolean }): {
    run(model?: string): Promise<void>;
    state: { kind: 'idle' } | { kind: 'loading' } | { kind: 'playing'; lit: number; plan: Plan } | { kind: 'done'; plan: Plan } | { kind: 'error'; type: string } | { kind: 'stale_unsaved' };
  };
  ```

  - `firstLive`: `reason` が無い最初の試行（実際に最初に送られる先）。`reason` のあるものは `skipped`（Cord blue で薄く）。`planReplay` は `reason` の**生の文字列を保持しない**（`ReasonCode` に写す。未知の語は `unknown`）。
  - 再生は `scheduler.after` で 1 ステップずつ `lit` を進める。`reduced`（`prefers-reduced-motion`）のときは最初から `done`。再生中の再実行・アンマウントでタイマーを必ず解除。
  - ルートに**未保存の並べ替え**があるとき、状態は `stale_unsaved`（サーバーの保存済みの順序をシミュレートする旨を出す）。

- [ ] **Step 1: 失敗するテストを書く**
  - `plan.test.ts`（表）: 通常（2 件、先頭が live）、先頭が `circuit_open` で 2 番目が live、全部 skipped（`firstLive` undefined）、`all_keys_disabled`（key なし）、空の `attempts`（`empty`）、未知の `reason`（`<script>`）→ `unknown` で生の文字列を保持しない、重複ターゲット
  - `useSimulate.test.tsx`（`ManualScheduler`）: `it('lights one step per tick and ends in done')`、`it('cancels timers on rerun and unmount')`、`it('shows done immediately under reduced motion')`、`it('maps 404/503/network to fixed error types without the message')`、`it('reports stale_unsaved when the editor has unsaved reorder')`、`it('makes no write call')`（`simulateRoute` 以外のメソッドが無い `Pick` 型）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test simulate` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `web: simulate replay plan with a closed set of reasons and injected scheduler`

---

### Task 11: シミュレートの UI（パッチ盤でコードが順に光る）と実 Relay の E2E

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `apps/relay-desktop/src/features/routes/{SimulateSlot,Patchbay,CordLayer,TargetJack,routes.css}.tsx`、`src/i18n/*.json`
- Create: `apps/relay-desktop/e2e/tests/simulate.spec.ts`

**Interfaces:**

- Consumes: `useSimulate`、既存の `Cord`（`packages/ui`）。コードは `lit` の番号までを **Brass の実線 + 試行順の番号**、`skipped` は **Cord blue で薄く + 理由ラベル**（形: ⊘）、`firstLive` に「最初に送られる先」の印。
- Produces: ルート画面の「シミュレート」ボタン（ルートが 1 つ以上あるとき。**動くようになった今だけ出す**）。「ドライラン: 何も送っていません」の常時表示。モデル欄（ルート名または既存のモデル名の `datalist`）。ターゲット 0 件・取得失敗・`stale_unsaved` の表示。結果はスクリーンリーダーに**1 つの文**（「openai/gpt-4o-mini に送られます。先頭の groq は休止中のため飛ばされます」）で伝え、点灯の 1 ステップごとには読み上げない。

- [ ] **Step 1: 失敗するテストを書く**
  - `Patchbay.simulate.test.tsx`: `it('lights cords in attempt order and numbers them')`、`it('skipped targets are dim, labelled and have a shape, not colour only')`、`it('always states that nothing is sent')`、`it('announces one sentence, not each step')`、`it('hides the button when there are no routes')`、`it('shows the unsaved notice when the order is dirty')`
  - E2E `simulate.spec.ts`（**実 Relay + `fake`**）: (1) 2 ターゲットのルートでシミュレート → 順序が設定と一致、(2) 先頭を 429 で数回失敗させて `circuit_open` にしてから → 先頭が skipped + 理由ラベル、(3) **シミュレートの前後で `GET /logs` の件数が変わらない**（上流を呼ばない）、(4) キーボードだけ（Tab → Enter）で完了、(5) `prefers-reduced-motion: reduce` で最終状態が即時、動いているアニメが 0
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test Patchbay` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`、`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test simulate patchbay`
- [ ] **Step 5: スクリーンショット批評** — 通常 / 先頭が休止 / 全滅 / ターゲット 30 件 / 長いモデル名 / 未保存。**基準**: (a) 光るコードがパッチ盤の既存の曲線・太さの延長で、新しい装飾に見えない、(b) 休止の薄さと Brass の差が light / dark の両方で読める、(c) 「ドライラン」の表示が目に入るが主役を奪わない、(d) 900px で試行の番号とターゲット名が重ならない。
- [ ] **Step 6: コミット** — `web: route simulate with lit cords, dry-run notice and real-relay checks`

---

### Task 12: ログの仮想化（窓表示）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/logs/{window,useWindowedRows}.ts(x)`、同テスト
- Modify: `apps/relay-desktop/src/features/logs/{LogsScreen,LogRow,logs.css}.tsx`（`content-visibility` 方式を窓表示に置き換え。行を固定高に）、`src/i18n/*.json`
- Test: `e2e/tests/logs-window.spec.ts`（新規）

**Interfaces:**

- Produces:

  ```ts
  /** 純粋: スクロール量とビューポートから、描画する行の範囲を出す。 */
  export function windowOf(p: { count: number; rowH: number; top: number; viewH: number; listTop: number; overscan: number; pinned?: number }): {
    start: number; end: number; padTop: number; padBottom: number;
  };
  export function useWindowedRows(p: { count: number; rowH: number; overscan?: number; focusIndex?: number }): { start: number; end: number; padTop: number; padBottom: number; containerRef: Ref };
  ```

  - 行高 `--log-row-h`（広い幅 44px、900px 以下で縦積みの 72px。`getComputedStyle` から読み、`window.matchMedia` の変化で更新）。`pinned`（フォーカス中・キーボードの移動先）は範囲外でも描画する。
  - `role="grid"` ではなく **`role="list"` + `aria-setsize` / `aria-posinset`**（行はリンク的な選択項目）か、`role="grid"` + `aria-rowcount` / `aria-rowindex` のどちらかに統一【計画時の判断: 既存の詳細を開く動作が「行を選ぶ」なので `listbox` / `option` 風にせず、`list` + `aria-posinset` / `aria-setsize` にする。既存の LogRow の `role` を壊さない】。
  - 新着は「新しい N 件」ボタンの背後に保留（既存の挙動を維持）。窓の計算は保留中の行を含めない。
  - キーボード: Up / Down / Home / End / PageUp / PageDown で行間を移動し、移動先をスクロールして描画する。Enter で詳細。フォーカスは行の入れ替えで失われない（`id` で追跡）。
  - **長い名前は 1 行で省略**（`title` に全文、詳細で折り返して全文）。

- [ ] **Step 1: 失敗するテストを書く**
  - `window.test.ts`（表）: 先頭 / 中ほど / 末尾 / count 0 / count < 1 画面 / `pinned` が範囲外 / オーバースキャン / 巨大な count（100,000）で O(1)
  - `LogsScreen.test.tsx`: `it('renders at most ~40 rows of 2000')`（`getBoundingClientRect` / `matchMedia` / `scrollY` をスタブ）、`it('keeps the focused row rendered when it scrolls out of the window')`、`it('End moves to the last row and renders it')`、`it('rows expose posinset and setsize')`、`it('new rows do not shift the window while reading')`、`it('a row keeps focus when rows are prepended')`、`it('long names are truncated with a title and full in the detail')`
  - E2E `logs-window.spec.ts`: 実 Relay に 1,200 件を作る（`fake` で連続リクエスト。`request.completed` を待つ条件待ち）→ DOM の行が上限以下、巻き尺の位置、キーボードだけで端まで移動、フォーカスリング 2px
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test logs` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`、`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test logs logs-window`
- [ ] **Step 5: スクリーンショット批評** — 0 / 20 / 2000 件、スクロール途中、900px の縦積み、長い名前。**基準**: (a) スクロール中に空白が見えない（オーバースキャンが足りる）、(b) 行の高さが固定でも ja の長い class ラベルが切れない（省略 + `title`）、(c) 2a-2 のレイアウトから退化していない（目盛・フォールバックの印）。
- [ ] **Step 6: コミット** — `web: windowed log list with fixed row height and keyboard navigation`

---

### Task 13: ログのフィルター拡張と巻き尺（全体の位置と失敗の目盛）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `apps/relay-desktop/src/features/logs/{logFilters,LogsScreen,useLogs,logs.css}.ts(x)`、`src/i18n/*.json`
- Create: `apps/relay-desktop/src/features/logs/{Scrubber,scrubberModel}.ts(x)`、同テスト

**Interfaces:**

- Produces:

  ```ts
  export type Outcome = 'all' | 'ok' | 'fallback' | 'failed';
  export interface LogFilters { route: string; errors: boolean; query: string; outcome: Outcome; target: string }  // 追加: outcome, target
  export function applyFilters(rows: RequestLog[], f: LogFilters): RequestLog[];     // 既存 + outcome（ok = 成功で試行 1 回 / fallback = 成功で試行 2 回以上 / failed = status>=400）+ target 完全一致
  export function countsByOutcome(rows: RequestLog[]): { ok: number; fallback: number; failed: number };
  /** 巻き尺: 行を N 個のバケットにまとめ、各バケットの最悪の結果（failed > fallback > ok）と、窓の位置を返す。 */
  export function scrubberModel(rows: RequestLog[], p: { buckets: number; windowStart: number; windowEnd: number }): { buckets: Outcome[]; thumb: { from: number; to: number } };
  ```

  - 巻き尺は右端の縦の帯（幅 10px）。目盛は形で区別（`|` 成功 / `Y` フォールバック / `x` 失敗。ダッシュボードの目盛と同じ語彙）。クリック・矢印キーで位置へ移動（`role="slider"` + `aria-valuetext`「全 1,980 件中 412 件目付近」）。装飾ではなく「数千件のどこにいるか」と「失敗がどこに固まっているか」を示す。
  - フィルターの結果件数「412 / 1,980 件」を表示（`aria-live="polite"` に要約だけ）。絞り込みの結果が 0 件のときの空状態は「条件に合うログがありません」+ 「条件を外す」（ログ 0 件の空状態とは別。後者はテストチャットへの誘導のまま）。`LOG_MAX` に達したら「これより古いログは絞り込みで」を表示（既存）。
  - 取得失敗（`invalid_config` 以外の 5xx / ネットワーク）は、古い一覧を残したまま帯のバナー + 「再試行」。

- [ ] **Step 1: 失敗するテストを書く**
  - `logFilters.test.ts`: `outcome` の 4 値 × 試行数の表、`target` の完全一致、組み合わせ（route + outcome + query）、`LOG_MAX` の上限、`countsByOutcome`
  - `scrubberModel.test.ts`: 空、少数（バケットより少ない行）、最悪の結果の優先順位、`thumb` の端、巨大な行数
  - `LogsScreen.test.tsx`: `it('filters by outcome and shows "N of M"')`、`it('zero matches shows a filtered-empty state with a clear button, not the first-run empty state')`、`it('scrubber is a slider with a value text and moves the window with arrow keys')`、`it('a failed fetch keeps old rows dimmed with a retry banner')`
  - E2E: 実 Relay で失敗とフォールバックを混ぜ、フィルターと巻き尺が一致する
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test logs` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`、`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test logs`
- [ ] **Step 5: スクリーンショット批評** — 失敗が固まっているログ、フォールバックが散らばるログ、絞り込み 0 件、取得失敗。**基準**: (a) 巻き尺が「ミニマップ」という新しい型に見えない（既存の目盛の語彙）、(b) 1px 刻みの目盛が light / dark で読める、(c) フィルター行が 900px で折り返して崩れない。
- [ ] **Step 6: コミット** — `web: log outcome and target filters with a tape-position scrubber`

---

### Task 14: i18n の完全性・空 / エラー状態・アクセシビリティの総点検（新旧の画面）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Modify: `apps/relay-desktop/e2e/support/audit.ts`（画面一覧にアシスタントの各状態・シミュレート・ログのフィルターを追加）、`e2e/tests/{matrix,a11y-2b,keyboard,secrets}.spec.ts`、`src/i18n/*.json`、画面ごとの空 / エラーの欠け
- Create: `apps/relay-desktop/src/i18n/coverage.test.ts`

**Interfaces:**

- Produces（機械の検査）:
  - `coverage.test.ts`: `it('every t() key used in src exists in both languages')`（ソースを走査し `t('…')` と `i18nKey` を集める。動的キーは `// i18n-keys: a.b, c.d` の注釈で列挙）、`it('no key in en/ja is unused')`（未使用キーは失敗。意図的な予備は注釈で許可）、`it('ja strings are not copies of en for user-facing labels')`（英単語のまま残った訳の検出。固有名詞の許可リスト付き）、`it('error and empty states exist for every screen')`（画面ごとの `*.empty.*` と `*.error.*` キーの存在）。
  - E2E: 新しい面（アシスタントの空 / 確認 / 待機 / 返信 / 各エラー、シミュレートの各状態、ログのフィルター 0 件・取得失敗）を `matrix` に加え、axe（light/en、dark/ja、dark/en、light/ja）、`prefers-reduced-motion` で動くアニメ 0、キーボードのみの通しフロー（アシスタントを開く → 例文 → 確認 → 送る → 提案 → 設定エディタ → 差分 → 保存 / シミュレート / ログのフィルターと行移動）、フォーカスリング 2px 以上、ダイアログの Tab / Esc。
  - `secrets.spec.ts` を拡張: アシスタントの往復のあと、**`/v1/chat/completions` へ送られたリクエスト本文**にトークン・キー値・認証情報リテラルが無い、ページ・ストレージ・URL・コンソールに無い、CSP 違反 0、外部ホストへの通信 0。敵対的な返信（Task 6 の表）を `route` で返しても、`window` / `document` に副作用が無い（スクリプト実行 0、ナビゲーション 0、追加の外部リクエスト 0）。

- [ ] **Step 1: 失敗するテストを書く**（上のもの。欠けているキー・状態があれば、ここで落ちる）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test i18n` → FAIL（欠けの一覧が出る）
- [ ] **Step 3: 欠けを埋める**（文言は UI デザイン計画 §4: 謝らず、何が起きたかと直し方、空は次の操作へ）
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: E2E（逐次。重い）** — `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test a11y-2b keyboard secrets` を先に、通ってから `matrix`（`--workers=2`）。フルスイートは Task 15。
- [ ] **Step 6: スクリーンショット批評** — 新しい面の light/en/1280、dark/ja/1280、light/ja/900 を実際に見る。**基準**: 空 / エラーの文が直し方を言っている、ja が切れない、Operator ink の漏れがない。
- [ ] **Step 7: コミット** — `web: i18n coverage, empty and error states, a11y and secrecy checks for the 2b surfaces`

---

### Task 15: スクリーンショット総点検・文書・followups・完了処理

**UI タスク**: 共通 UI 手順を実行する（Task 16 相当の総点検）。

**Files:**

- Modify: `docs/relay-desktop.md`（アシスタントのセキュリティモデル: 何を送るか・伏せ字・提案の経路・無効化できないこと、シミュレートの意味、ログの窓表示、UNVERIFIED の一覧）、`docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui-followups.md`（解決した項目に取り消し線と参照）、`NOTICE` / `check:notice` に変更が要らないことの確認
- Create: `docs/superpowers/plans/2026-12-28-relay-phase-2b-desktop-polish-followups.md`

**Interfaces:**

- Produces: followups 文書（2a-2 と同じ形）。内容: 1. 状態の要約（Tauri は UNVERIFIED のまま）、2. 手動受け入れチェックリスト（実 WebView での IME 入力、スクリーンリーダー（NVDA / VoiceOver）での伝票・提案・巻き尺の読み上げ、実プロバイダーのモデルでの提案の質、`forced-colors` の実機、Linux / macOS / Windows のフォント）、3. Relay 側の followups（本文を渡すシミュレート、`X-Frapto-Warning` の公開、キーのイベント）、4. 持ち越し（ストリーミングの返信、アシスタントのツール実行（無し）、会話の永続化（無し）、ログの `since` による時間範囲、モデル画面・利用量グラフ）、5. 既知の不安定なテスト、6. 画面ごとの批評の記録、7. 監査の結果、8. 範囲外の表、9. 再現手順。

- [ ] **Step 1: フルスイートを逐次で実行する**
  ```sh
  pnpm install --frozen-lockfile && node_modules/.bin/prettier --check . && node_modules/.bin/eslint .
  pnpm -r typecheck && pnpm -r test && pnpm test:scripts
  pnpm gen:api && git diff --exit-code -- packages/api-client/src/generated
  pnpm check:pins && pnpm --filter relay-desktop build && pnpm check:notice && pnpm check:bundle && pnpm check:cli-bundle
  (cd apps/relay-desktop/src-tauri && cargo test -p relay-link)
  PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop e2e   # workers: 2
  git diff --stat f5dcdac HEAD -- relay/ spec/ apps/relay-desktop/src-tauri/   # 空であること
  ```
  失敗したら `superpowers:systematic-debugging`。flake は 2a-2 の followups の既知のもの以外を**隠さず**記録する。
- [ ] **Step 2: 全画面 × 12 組のスクリーンショット** — `matrix` で全画面 × `light|dark` × `ja|en` × `900|1280|1600` を撮り（アシスタント・シミュレート・ログの新状態を含む）、機械で測り（横スクロール・はみ出し・重なり・動くアニメ）、そのうえで少なくとも次を実際に開いて見る: アシスタントの返信（提案 OK / NG）・確認・エラー、シミュレート（休止あり）、ログ（2000 件・フィルター 0 件）、Settings（提案由来の下書き）。「Design plan」の既定の型の 5 項目（吹き出し・紫グラデ・SaaS カード・大文字ラベル・大きな数字）に、どの画面も当てはまらないことを記録する。
- [ ] **Step 3: 文書と followups を書く**（上記）。`prettier --check` が通る。
- [ ] **Step 4: 自己レビュー** — Review Focus の 7 項目それぞれに対応するテストの名前を followups の表に書く（無ければ足す）。
- [ ] **Step 5: コミット** — `docs: relay desktop phase 2b security model, followups and audit record`

---

## 完了条件

- [ ] `pnpm install --frozen-lockfile`、`prettier --check .`、`eslint .`、`pnpm -r typecheck`、`pnpm -r test`、`pnpm test:scripts`、`pnpm gen:api && git diff --exit-code -- packages/api-client/src/generated`、`pnpm check:pins`、`pnpm --filter relay-desktop build`、`pnpm check:notice`、`pnpm check:bundle`、`pnpm check:cli-bundle` がすべて通る。**新しい npm 依存は 0 件**（`relay-desktop` → `@frapto/agent-core` のワークスペース参照 1 行のみ）。`git diff --stat f5dcdac HEAD -- relay/ spec/ apps/relay-desktop/src-tauri/` が空。
- [ ] `pnpm --filter relay-desktop e2e`（実 `frapto-relay` + `fake`）のフルスイートが `workers: 2` で通り、2a-2 のテストが退化していない（2a-2 の完了条件の E2E `GUI only: key → providers → route → test chat → fallback visible` を含む）。
- [ ] **アシスタント**: (a) `@frapto/agent-core/browser` が `node:*` を引かず、`relay-desktop` の本番ビルドに `node:` が無い。(b) 文脈パックと実際の `chat` のリクエスト本文に、トークン・キー値・認証情報リテラルが 0（敵対的な設定のテストと E2E の両方）。(c) 「この内容で送る」を押すまで `chat` が 1 回も飛ばない。(d) 敵対的な返信（制御文字・`<img>`・`javascript:` リンク・巨大・認証情報入り・`[server]` の書き換え）が、描画・ストレージ・ネットワーク・保存に副作用を起こさない。(e) アシスタントの操作だけで書き込み系の Admin API が 1 回も呼ばれず、提案は設定エディタの下書きに入るだけで、保存は利用者が既存の保存で行う（412 の競合ダイアログも効く）。(f) アシスタントのコードに書き込み系メソッドの参照が無い（型・lint・テスト）。(g) エラー表示は固定の文言で、ピアの文面が画面・`console`・例外に出ない。
- [ ] **シミュレート**: 実 Relay で、試行順が設定と一致し、休止中のターゲットが理由つきで飛ばされ、**実行の前後でログの件数が変わらない**（上流を呼ばない）。「ドライラン」が常に表示される。未知の理由が固定文言になる。`prefers-reduced-motion` で即時表示。
- [ ] **ログ**: 2,000 件でも描画される行が上限以下で、キーボードだけで端まで移動でき、フォーカスが新着・絞り込みで失われない。フィルター（結果・ターゲット・ルート・検索）の件数が巻き尺と一致する。絞り込み 0 件・取得失敗・ログ 0 件の 3 つの状態が別の画面として存在する。
- [ ] **アクセシビリティ・i18n**: axe（light / dark × ja / en、新旧すべての面とダイアログ）違反ゼロ。ダイアログの背景が inert。キーボードのみで、アシスタント・シミュレート・ログのフィルターと行移動を含む主要フローが完了する。`prefers-reduced-motion` で動くアニメ 0。`ja.json` と `en.json` のキー集合が一致し、使われているキーがすべて存在し、未使用のキーが無い。ハードコード文字列の lint が通る。
- [ ] **デザイン**: 全画面 × 12 組のスクリーンショットを実際に見て批評した記録が followups にある。Operator ink が「モデルが書いたもの」以外に使われていない（テスト）。「Design plan」が避けると書いた型（吹き出し・紫グラデ・SaaS カード・大文字ラベル・大きな数字）にどの画面も当てはまらない。
- [ ] **UNVERIFIED の明示**: Tauri の実ビルド・実行、実 WebView での IME、スクリーンリーダー、`forced-colors` の実機は、手動受け入れチェックリストに未実施として書かれ、検証できたと書かれていない。
- [ ] 範囲外（利用量グラフ、モデル画面、自動起動、自動アップデート、アシスタントのツール実行・ストリーミング・会話の永続化、本文を渡すシミュレート、第三者ライセンス文の同梱）は機能として入っていない（ラックの無効項目は残る）。
