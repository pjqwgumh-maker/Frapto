# Phase 2b（Relay Desktop の仕上げ: アシスタント・シミュレート・窓表示のログ）followups

計画: `2026-12-28-relay-phase-2b-desktop-polish.md`。前のフェーズ: `2026-12-20-relay-phase-2a-2-desktop-ui-followups.md`（2b で解消した項目は、そちらに取り消し線と参照を入れた）。使い方・セキュリティモデル・シミュレートの意味・ログのフィルターの範囲・未検証の一覧: `docs/relay-desktop.md`。

## 1. 状態の要約

- ページ側（`apps/relay-desktop` の React）は、2a-2 に加えて次を実 `frapto-relay`（`fake` プロバイダー）に対して機械検証済み: アシスタントのパネル（確認してから送る・返信の解析・提案の検査・設定エディタの下書きへの受け渡し）、ルートのシミュレート（ドライラン・リプレイ）、窓表示のログ（2,000 件・キーボード移動・フィルター・巻き尺のスクラバー・3 つの失敗 / 空の状態）、アナウンスの一本化、ダイアログ背景の inert、空状態とエラー状態の整理。
- **Tauri シェル（`apps/relay-desktop/src-tauri`）は、2b でも一度もビルド・実行していない。ランタイムは UNVERIFIED。** 2b では `src-tauri` に差分を入れていない（`git diff --stat f5dcdac HEAD -- relay/ spec/ apps/relay-desktop/src-tauri/` が空）。
- 実プロバイダーにつないだアシスタントの回答の質、実 WebView の IME、スクリーンリーダー、実機の高コントラスト、実ブラウザのズーム、実速度（380 ms）のリプレイは、自動テストでは確かめられていない。下の 2. に未実施として置いた。
- 新しい npm 依存は 0 件（`relay-desktop` → `@frapto/agent-core` のワークスペース参照 1 行のみ）。

## 2. 手動受け入れチェックリスト（実 OS・実 WebView・実プロバイダー。自動テストの対象外）

結果をここに追記する。**どれも未実施。検証できたとは書かない。**

- [ ] **Tauri 実ビルド・実行** — UNVERIFIED。2a-2 の同名の項目（`tauri build`、sidecar、トークン受け渡し、実キーチェーン、CSP、終了・再読込ガード）に加えて、アシスタントの `chat`（120 秒のタイムアウト）が Tauri の WebView の CSP（`connect-src` の loopback）で通ること。
- [ ] **実 WebView での IME（日本語入力）** — 未実施。アシスタントの質問欄で、変換中の Enter と Ctrl/Cmd+Enter が「送る」にならない（`isComposing` の経路。jsdom では再現できず、単体テストは無い）。設定エディタ（CodeMirror）とログの検索欄でも、変換の確定が壊れない。
- [ ] **スクリーンリーダー（VoiceOver / NVDA）** — 未実施。アシスタントの返信が 1 回だけ読まれる（アナウンサーは 1 つ）、提案の「設定エディタで確認する」後に通知の帯へ移ったフォーカスが妥当、ログ行が「812 / 2,000」と読まれる（`aria-posinset` / `aria-setsize`）、ダイアログの背景（`inert`）に仮想カーソルが出ない、シミュレートの結果が文として読まれる。
- [ ] **高コントラスト・強制カラー（実機）** — 未実施。`forced-colors: active` のエミュレーション（Chromium）では、失われる情報が無く Tab のリングが出ることをテスト済み。Windows の高コントラスト・macOS の「コントラストを上げる」で、Provenance の刻印、スリップの穴あき端、巻き尺のスクラバー、ランプの形が読める。
- [ ] **実ブラウザのズーム・OS の文字拡大** — 未実施。200% のテキスト / ズームのエミュレーションはテスト済み。実際の 200% ズームと、640 px 幅のウィンドウ。
- [ ] **実プロバイダーでのアシスタントの回答の質** — 未実施。テストは `fake` プロバイダーと、ページ側で差し替えた `chat` だけ。実モデルで、「なぜフォールバックしたか」が文脈パックの内容から答えられるか、提案の TOML が検査を通るか、日本語で返るか、2,048 トークンで切れた返信の見え方。文脈パックが 24 KiB に収まる大きさの設定でも、回答が実用になるか。
- [ ] **実速度（380 ms）のリプレイの動き** — 未実施。テストは偽の時計。コードのつながり方（ルートの長さに応じた 6,000 ms の上限）は単体テスト済み。目で見て、コードが順に点く動きが読める・酔わない。
- [ ] **Windows / macOS** — 未実施。フォント（Schibsted Grotesk、Martian Mono、日本語のフォールバック）と、文字間・行間、Japanese の折り返し（`word-break: auto-phrase` は Chromium 119+ のみ。WebKit / WebView2 の古い版では無視され、行末に短い孤立行が出うる）。
- [ ] **実 Relay での大量ログ** — 未実施。テストは 2,000 行のモック Relay と、実 Relay の少数の行。実 Relay が 1,000 件ずつ返す挙動での「古い要求を読む」と、フィルターの範囲の注記。

## 3. 未解決の項目（progress.md と各タスクの報告書の「Left / WATCH」の全件）

### 3.1 テストの不安定さ（flake）

- `packages/agent-core` の `trust.test.ts` "keeps at most 500": 負荷のあるマシンでタイムアウトすることがある。`/tmp/frapto-trust-*` を残す。2b では触っていない（既存）。
- `packages/agent-core` の `display.test.ts` "createDisplayStream: memory and latency stay bounded": Task 15 の `verify2.sh`（各パッケージの Vitest を続けて走らせる最中）で 1 回落ち、単独実行では 3,491 件すべて通った。`trust.test.ts` と同時に落ちたので、同じ負荷依存のタイミング（flake）と見ている。2b では触っていない。
- `packages/agent-core` の `manager.reconnect.process.test.ts`: 修正ラウンドの `verify2.sh`（負荷あり）で 1 回落ち、単独では全件通った。同じ負荷依存の flake と見ている。2b では触っていない。
- `logs-scrubber.spec.ts` "real relay: the 40 failures older than the newest 260 requests are found by the outcome filter and by the search (review I2)": Task 15 の最後のフルスイートで 1 回落ち、再試行で通った（`.logs-count` が期待の「100」でなく「136」）。実 Relay に 260 件を送ったあと、最初の読み取りより先にライブの行が届く競合と見ている。CSS の変更とは無関係（1 回目のフルスイートでは通っていた）。
- ~~`dashboard.spec.ts:164`（reduced-motion の競合）。~~ 直した（全体レビュー I-3）: 最新の目盛りの要素を待ってから計算済みスタイルを読む。`--repeat-each=5` で 5/5。
- `app-shell` の E2E: 1 回だけ落ちた（T10-13）。原因はバナー全体の文言を探していたこと。`.fr-banner` に絞って直した（再発なし）。
- `LogsScreen` の LOG_MAX テスト: 2,000 行の描画が `waitFor` の既定 1 秒を超えていた。20 秒に延ばして直した（T7）。
- **固定時間の待ち（`waitForTimeout`）が 2b の E2E に 3 か所残る。** 「起きないこと」の確認で、条件を待てないため: `whole-app.spec.ts` の 2 か所（ライブ領域が 2 つ目を言わない 1.5 秒、敵対的な返信のリンクを押したあとの 0.5 秒）と `simulate.spec.ts` の 1 か所（Enter を押しっぱなしでも POST が 1 回、0.8 秒）。この種の否定の確認は固定の窓で、**偽の成功（窓より遅い退行を見逃す）にはなりうるが、偽の失敗にはならない**。それぞれコメントに理由を書いた。計画の「固定スリープを使わない」からの逸脱で、肯定側の待ち（200% の文字の落ち着き、`dashboard.spec.ts` の最新の目盛り）は条件待ちに直した。2a-2 から残る `waitForTimeout`（`config`、`keys`、`routes`、`routes-edit`、`ui-gallery` の各 150〜300 ms、`support/app.ts` の 250 ms、`support/audit.ts` の撮影前 900 ms）は、2b では触っていない。
- タイムアウトで落ちた Playwright は、`vite preview` を :4173 に、`/tmp/frapto-e2e-bin-*` を残す。pid とパスを指定して消す。

### 3.2 アシスタント

- **401 の更新で `chat` の POST が 1 回再送される**（`packages/api-client/src/http.ts`。既存の挙動で、2b では変えていない）。トークンが期限切れのとき、質問が 2 回送られうる（文脈は同じ。レビューで見せたものと同一）。ここを変えるなら、`chat` だけは再送しない。
- **提案は削除ができない**: プロバイダーとルートを消す提案は、設計上受け付けない（検査が追加・変更だけを通し、パネルがそう言う）。消すのは設定エディタで手でする。
- **リダクターの推測（ヒューリスティック）が過剰に隠すことがある**: Base64 や 16 進に見える長い文字列（ID、ハッシュ、長いモデル名）が `[redacted]` になる。安全側に倒してある。実設定で困るなら、`agent-core` の形の規則を見直す（別タスク）。
- **複数行の TOML 文字列は、まるごと隠される**: 認証情報かどうかを行ごとに判定できないため。長い複数行のコメント・説明文が文脈から消える。
- **形による隠しは、英数字の直後では効かない**: `xsk-...` のように、英字・数字に直接つながった認証情報の形は、形の規則では隠れない（`agent-core` の既存の性質）。文脈パックの検査は別に、トークンと登録済みの秘密を、平文・Base64・16 進・分割のすべてで探す（`pack.test.ts`）ので、Relay 自身の秘密はこの経路で守られている。
- **キャンセルは、ページ側の待ちを中止するだけ**: Relay 側の `chat` は走り続けうる（プロバイダーには届いて課金されうる）。パネルは「結果は不明」の固定文言を出す。
- **確認（review）の再読込に、最新 20 件のログが含まれる**: 新しいリクエストが 1 件でも入ると、送る直前に文脈が変わり、確認の画面へ戻る（仕様どおり。誤って古い内容を送らないため）。活発な Relay では、戻りが続きうる。
- **新しく足したルートは、ハンドオーバーの警告に出ない**（そのルートを指すデフォルト / エイリアスの変更は出る）。ポリシー値の変更も警告の対象外。
- **返信の中で、改行・空白の連なりで割られたトークンは隠れない**（例: `frt_7f3a9c` + 改行 + 残り）。ゼロ幅文字・Base64・16 進での分割は隠れる。モデルはトークンを受け取らないので再現できず、影響は小さい。直さなかった理由: 直すには `agent-core` の共有リダクター（CLI も使う）に、登録済みの値を空白を挟んでも探す正規表現を足すことになり（16 文字以上の値だけなら散文の過剰マスクは避けられるが）、ストリームの `holdFrom` の前提と CLI の毎回の処理時間に触れる。アシスタントの層だけでは、秘密を知らないので安全に作れない。必要なら `agent-core` の別タスクで。
- **ハンドオーバーが旗を立てない変更**（差分には出るので、利用者は保存前に見る）: 参照でない独自ヘッダーのリテラル（`x-auth = "..."` など。認証情報リテラルの検出にかからない）、同じ origin の `base_url` のパスの変更（`/v1` → `/evil`）、`version = 2`。ポリシーの予算の値と新しいルートが旗の対象外なのは、設計として上に書いた。
- **`simulateRoute` は `AssistantPort` にあるが、`gather()` は呼ばない。** 文脈パックの `simulation` 節も、今は埋まらない。読み取りが少ないだけで害は無いが、ポートの面とこの文書の記述は、実際の挙動より広い。
- `tomlToProposal` は JSON を経由するため、日付・`inf` / `nan`・2^53 を超える整数の往復は保証しない（設定のスキーマに現れない型なので実害は無い見込み）。
- システムプロンプトに、ルートの `id` と `name` の取り違えを避ける規則が無い。
- `pack.ts` が、`category` の無いルートを `category=?` と出す（`chat` と出すべき。読む側のモデルを惑わしうる）。
- 設定画面を開くと、通知の帯にフォーカスが移る（ソースごとに 1 回）。`/settings` へ、ルートの未保存の下書きを持ったまま移る経路のテストは無い。E2E のフィクスチャ `BASE` は、スキーマに無い型を使っている。

### 3.3 float `5.0` → `5` は、Go のデコーダーと食い違うか（解決）

**食い違わない（安全）。** `smol-toml` は `5.0` を JS の数値 `5` に読むので、書き戻しで `5` になりうる。Relay の Go デコーダー（`BurntSushi/toml` v1.6.0、`decode.go`）を読んで確かめた（読み取りのみ。`relay/` は変えていない）: `unifyFloat64` は TOML の整数（int64）を float フィールドに受け付ける（2^53 までは厳密）。逆に `unifyInt` は浮動小数のデータを整数フィールドに受け付けない。だから、`5.0`（float フィールド）を `5` に書き直しても、有効な設定が無効になることはない。整数フィールドに `5.0` と書いた設定は元々無効で、書き直しでは変わらない。

### 3.4 2a-2 の画面に残るもの: ピアの文面をそのまま出す

- **2a-2 の画面は、Relay の検証・エラーの文面（`.message` / `problems`）をそのまま出す。** 2b で入れた機能（アシスタント、シミュレート、窓表示のログ）は、ピアの文面を出さず、コード（type / class / status）から選んだ固定の文言だけを出す。`i18n/coverage.test.ts` がその 3 か所の `.message` / `.detail` / `.problems` / `.stack` の読み取りを禁じる。Relay の文面は、利用者が打った値（ヘッダーの値など）を含みうる。API クライアントの `scrub()` が消すのはトークンと呼び出し側が渡した `redact` の値だけで、すべての呼び出しが渡しているわけではない（読んだ範囲の推測）。
- 該当する画面・部品（全件。`i18n/peerText.test.ts` の許可リストと一致）:
  - Providers: `ProvidersScreen.tsx`（操作の失敗）、`ProviderForm.tsx`（問題・警告・保存の失敗）、`providerTypes.ts`（問題をフィールドへ対応づける）。
  - Keys: `AddKeyDialog.tsx`（追加の失敗）、`KeyRow.tsx`（確認の失敗）、`KeysScreen.tsx`（操作の失敗）、`ProbeLine.tsx`（接続確認の `detail`）。
  - Settings: `ConfigScreen.tsx`（バナーの `[type, message]`）、`Problems.tsx`（設定の検証の問題）、`useConfigEditor.ts`（問題を運ぶだけ）、`tomlCheck.ts`（TOML パーサー自身の文面。Relay ではない）。
  - Test chat: `TestChatScreen.tsx`（`ServerText`）、`useTestChat.ts`。
  - Routes: `saveRoute.ts`（保存の失敗）、`CreateRouteDialog.tsx`、`DeleteRouteDialog.tsx`、`TargetJack.tsx`（ターゲットごとの問題）、`RoutesScreen.tsx` / `Patchbay.tsx` / `layout.ts` / `useRouteEditor.ts`（問題を運ぶだけ）。
- **新しい読み取りは閉じた一覧で止める。** `i18n/peerText.test.ts` が、テスト以外のソースで `.message` / `.detail` / `.problems` / `.stack` を読むファイルの集合を、上の一覧（`RENDERS` = 画面に出る、`LOCAL` = 運ぶだけ・自前のパーサー）と完全に一致させる。新しいファイルが読むと落ち、読まなくなったファイルが一覧に残っても落ちる（変異: `features/keys/` にファイルを足すと RED を確認）。一覧を増やすときは、この節にも足す。
- 直し方（別タスク）: 画面ごとに、Relay の `type` から固定の文言を選ぶ対応表に置き換える。検証の問題は、パス（どのフィールドか）と種別だけを出し、文面は出さない。

### 3.5 ログ（窓表示・フィルター）

- 検索語の入力の途中候補（typeahead）は無い。
- 深い位置にいるときにフィルターを変えても、スクロール位置が先頭に戻らない（行数が変わるので、見える行は変わる）。
- 900 × 900 では、シミュレートのバーが折り返しの下に来る。
- シミュレートのターゲット選択は、読み込み済みのターゲットだけを並べる。
- 行の高さは 56 px（狭いと 80 px）。最初の案の 44 / 72 より高い。2 行に収めるためで、行の中身は `title` で全文が出る。
- **モック Relay は `limit` を無視する**（E2E 用）。「一致なし」の表示に「2,000」と「1,000」の数字が並ぶのはこのため。実 Relay は 1,000 で切る。
- 900 px では、フィルターの帯が最初の行の前に約 400 px を取る。読めるので残した（上の批評）。

### 3.6 デザイン・言語

- 日本語の画面でも、刻印は Latin の "Assistant" のまま（設計。固有名として扱う）。
- 折り返し: `html:lang(ja) { word-break: auto-phrase }` を 2b の監査で入れた（下の 6.）。Chromium 119+ 以外では無視される。
- マトリクスの「避ける型」の測定（`e2e/support/measure.ts`）は、`text-shadow` と `filter: drop-shadow` を見ない。丸すぎる角（ピル形）は、ランプと同じ「丸」として免除している。この 2 つの方法で型を破っても赤くならない。
- アシスタントの提案のスリップの中に、Relay の事実である「拒否の理由」が、モデルの刻印（Assistant の提案）のスリップの中に並ぶ。本文の色は通常色なので区別はつくが、刻印の下に Relay の文が入ること自体は残した。

## 4. Review Focus の 7 項目とテストの対応

テストの名前は、実際にある名前。（`*.test.ts(x)` は Vitest、`*.spec.ts` は Playwright）

| # | 観点 | 証明するテスト |
| --- | --- | --- |
| 1 | 秘密がモデルに行かない | `pack.test.ts`: "never contains the relay token or any registered secret, in plain, base64 or hex" / "removes token-shaped strings from every field" / "a token split by a zero-width character or an escape is still removed" / "keys carry no masked and no ref, whatever else the input holds" / "drops provider key entries that are not references, and header values" / "strips user info and query strings from base_url"。`port.test.ts`: "has no way to the raw config file" / "pins view=assistant: a caller cannot name another view" / "listKeys never hands out masked or ref, whatever the client returns"。`useAssistant.test.tsx`: "shows a question with a secret in it only in masked form, and sends that form" / "the request body messages are the messages the review shows, system prompt and history included"。`whole-app.spec.ts` "the assistant sends no token or key: the chat body, the page, the storage and the address are clean"。`assistant.spec.ts` "what leaves is what the review showed, and holds no token or planted secret"。 |
| 2 | モデルの出力が何も実行しない・何も書かない | `parse.test.ts`: "control, ANSI, OSC and bidi characters are gone from every block" / "puts markup inside a code block as literal text too" / "an unclosed fence is a code block and never a proposal"。`proposal.test.ts`: 認証情報のリテラル・`[server]`・大きさ（"refuses a proposal one character over the limit, at any size above it"）・参照の検査（"checks every key in the list and every header reference"）・"never puts a piece of the input in the verdict"。`useAssistant.test.tsx`: "puts the reply through the parser only: markup stays text, a bad proposal is rejected" / "never writes to storage or the console" / "never calls any method outside AssistantPort"。`port.test.ts`: "AssistantPort has no write methods" / "is frozen: a writer cannot be bolted on later"。`eslintRule.test.ts`: "linting putConfig inside the assistant fails"。`whole-app.spec.ts` "hostile replies change nothing: no write, no config edit, no extra request, no dialog"。`assistant.spec.ts` "a hostile reply is text: no link, image, script, request or dialog"。`assistant-handover.spec.ts` "a proposal is text: markup in it is shown, never run"。 |
| 3 | 提案は人が確認して初めて保存される | `assistant-handover.spec.ts`: "hand-over writes nothing; only Save sends one PUT with If-Match" / "another writer saving first still ends in the existing conflict dialog, with no write" / "a refused proposal has no hand-over button at all" / "unsaved edits are never replaced without showing them and asking" / "a provider that moves to another host is stopped at a warning first"。`HandoverDialog.test.tsx`（"Escape or the close button is a cancel, not a yes"）、`useHandover.test.tsx`、`handover.test.ts`。 |
| 4 | ピアの文面を反射しない | `AssistantPanel.test.tsx`: "every error code has a fixed message and a next step, in both languages"（ピアの文面 `PEER-SAYS-sk-LEAK ...` が DOM に出ない）。`useAssistant.test.tsx`: "mapError and mapChatFailure are total over odd inputs" / "never writes to storage or the console" / "keeps going when one read fails, and fails with a fixed code when all do"。`i18n/coverage.test.ts`: "no `.message`, `.detail` or `.problems` of an error or reply reaches the screen"。`logs-scrubber.spec.ts`（取得失敗の 503 の本文が DOM に出ない）。`LogsWindow.test.tsx` "server text in a row stays text, in the title as well"。`simulate/noWrites.test.ts` "the only client call is simulateRoute"、`simulate/i18n.test.ts`、`simulate/useSimulate.test.tsx`。`secrets.spec.ts` と `watch` フィクスチャ（コンソール・ページエラー）。 |
| 5 | シミュレートが嘘をつかない | `simulate-real.spec.ts` "a real simulate sends nothing upstream and changes nothing"（実 Relay で、ログの件数・config の ETag・キーの健康が前後で同じ）/ "an unknown route is a fixed not_found error"。`simulate.spec.ts`: "the replay follows the config order, lights every cord and passes axe in both themes" / "a target whose circuit is open is tried last, with the reason in words" / "a simulation writes no log row, moves no config and calls nothing upstream" / "with reduced motion the final state is immediate and nothing animates" / "a finished replay is dropped when the route is reordered in the config file (review I1)"。`plan.test.ts`（純粋関数・6,000 ms の上限）、`i18n.test.ts`（未知の理由の固定文言）、`useSimulate.test.tsx`（保存前の並べ替え = `stale_unsaved`）。画面の「ドライラン」と範囲の文（`routes.simulate.dry` / `routes.simulate.scope`）は `simulate.spec.ts` が常に見る。 |
| 6 | 窓表示の正しさ | `LogsWindow.test.tsx`: "renders at most ~40 rows of 2000" / "rows expose posinset and setsize, and the numbers follow the window" / "End moves to the last row and renders it" / "a move off the window renders the target before it takes focus" / "new rows do not shift the window while reading" / "a burst of 5,000 live events leaves 2,000 rows held and a small DOM"。`window.test.ts`、`useWindowedRows.test.tsx`。`logs-window.spec.ts`: "puts a small window of 2000 rows in the DOM, each exactly one row high" / "scroll anywhere and the viewport is never blank" / "keyboard alone reaches both ends; the row is rendered, in view, and ringed at 2px" / "new requests wait behind the button and do not move what is on screen"。 |
| 7 | キーボードと支援技術 | `whole-app.spec.ts`: "the 2b surfaces with the keyboard only: assistant, proposal, editor, diff, save, simulate, log filter and row" / "keyboard: every control is reached by Tab, none traps, each shows a ring of 2px or more" / "one announcer: a request and its failure are said from the one region, and no other region changes" / forced colours と 200% のテキスト。`assistant.spec.ts`: "keyboard only: open, choose a route, ask, review, send, read, close" / "900px: the panel is an overlay, the page behind is inert and Tab stays inside" / "reduced motion: nothing in the panel animates"。`a11y-2b.spec.ts` "behind an open dialog nothing can be reached with Tab and the app root is inert"。`a11y.spec.ts`、`keyboard.spec.ts`（全画面・全ダイアログ。監査の画面表 `SCREENS` を共有）。`liveRegions.scan.test.ts`（ライブ領域は 1 か所で作る）。 |

## 5. 範囲外（機能としては入っていない）

| 項目 | 状態 |
| --- | --- |
| 利用量グラフ | ラックの「Usage」は無効項目のまま。 |
| モデル一覧の画面 | ラックの「Models」は無効項目のまま。 |
| 自動起動 / 自動アップデート | 無し。 |
| アシスタントのツール実行 / ストリーミング / 会話の保存 | 無し。1 回の `chat`、メモリ上の履歴（20 ターンまで。送るのは直近 12）。 |
| 本文を渡すシミュレート | 無し。ルートと（任意の）モデル名だけ。 |
| 提案による削除 | 無し（3.2）。 |
| **第三者ライセンス文の同梱（リリースブロッカー。Phase 2 / v1.0 の配布まで）** | 変わらず未対応。`NOTICE` と `check:notice` が扱うのはフォント（OFL）だけ。2b の `relay-desktop` → `@frapto/agent-core` は同じ Apache-2.0 の自リポジトリの参照で、`NOTICE` に足すものは無い（`pnpm check:notice` は変更なしで通る）。 |
| Go 側の followups（`X-Frapto-Warning` の Expose-Headers、キーのイベント、Windows の graceful stop ほか） | 2a-2 の followups の 3. のまま。`relay/` と `spec/` は凍結。 |
| `tauri.conf.json` の `identifier` | 仮のまま。 |

## 6. 画面ごとの批評（目で見た記録）

撮影: `pnpm --filter relay-desktop exec playwright test matrix`（`apps/relay-desktop/e2e/__shots__/audit-<画面>-<theme>-<lang>-<幅>.png`、コミットしない）。45 画面（2a-2 の 31 に、アシスタント・シミュレート済み・ログの窓とフィルターなど 2b の状態を足した。このタスクで `assistant-proposal`、`assistant-proposal-refused`、`settings-proposal-draft` を足した）× light / dark × ja / en × 900 / 1280 / 1600。全部を機械で測り（横スクロール、はみ出し、重なり、動いているアニメ、**避ける型（後述）と Operator ink の場所**）、そのうえで、次の PNG を実際に開いて見た: アシスタントの返信・確認・提案・拒否された提案・エラー・オーバーレイ（900）、設定の下書きと通知、ルートのシミュレート後、ログの 2,000 件（先頭・中ほど・狭い幅）・絞り込み 0 件・新着・取得失敗。ログの 2,000 件・フィルター・新着・取得失敗は、6 組（light/en/1280、dark/ja/1280、light/ja/900、dark/en/1600、dark/ja/900、light/en/900）の追加撮影 66 枚でも見た（一時の撮影用で、コミットしていない）。

新しい語彙: **スリップ**（穴あき端の紙片。アシスタントの返信・提案・エラー）、**刻印**（Provenance。`◇ Assistant`）、**ListenLine**（「送る内容」を、回線モニターの読み取り行として見せる）、**巻き尺のスクラバー**（ログ全体の位置と失敗の塊）、**Operator ink**（モデルが書いた文だけの色）。

| 画面 | 見たこと | 直したこと / 残したこと |
| --- | --- | --- |
| アシスタントの返信（light/en/1280） | 穴あき端のスリップに `◇ Assistant` の刻印、利用者の行は右寄せの 1 行、吹き出しは無い。本文は Operator ink の淡い紙色の上。 | 変更なし。 |
| 確認（dark/ja/1280、light/en/900） | 「送る内容」が読み取り行と本文で並び、見出しの上の罫線がやや強いが、区切りとして機能する。900 では右から出るオーバーレイで、背後が見える。 | 罫線は残した（区切りとして必要）。 |
| 提案（light/en/1280） | スリップ内に等幅の TOML、注記、「Review in the config editor」。内側のスクロールが次のスリップを切るのは設計どおり。 | 変更なし。 |
| 拒否された提案（dark/ja/1280） | 固定の理由、ボタンは無い。 | **欠陥: ja の説明文の最後の行が「た。」だけになっていた。** 下の 7. で直した。Relay の事実（拒否の理由）が、モデルの刻印のスリップの中に入る点は 3.6 に残した。 |
| 設定の下書きと通知（dark/ja/1280、light/en/900） | 帯の刻印 `◇ Assistant`、差分の「Changes 1 / Added routes[name=steady]」。 | **欠陥: ja の帯の最後の行が「さい。」だけ。** 同じ修正で直った。差分の中身が JSON の 1 行で出る（2a-2 からの表示）のは残した。 |
| ルートのシミュレート後（light/en/1280、dark/ja/900） | コード、試行のタグ、文のリストが同じ順。ドライランの文と範囲の文が常に出る。 | 変更なし（`bad/m` の健康は時刻に依存する撮影の揺れで、欠陥ではない）。 |
| ルートが 0 件のアシスタント（dark/ja/900） | 「アシスタントにはルートが必要です」と「ルート画面へ」の 1 つの操作。背後の初回セットアップが見え、オーバーレイの境界がはっきりしている。 | 変更なし。 |
| アシスタントのエラー（dark/en/1600） | 固定の文面、「Review again / Dismiss」。ピアの文面は無い。 | 変更なし。 |
| ログ 2,000 件（先頭 dark/ja/900、中ほど light/en/1280） | 窓表示の行、巻き尺に失敗の塊、件数「All 2,000 / Served 1,656 / Fallback 210 / Failed 134」。 | 900 ではフィルターの帯が最初の行の前に約 400 px を取る。読めるので残した（3.5）。 |
| 絞り込み 0 件（dark/ja/1280） | 0 件の画面が「ログ 0 件」と別の文面と戻る手段を持つ。 | モック Relay が `limit` を無視して、件数の行と空状態で数字が違う（3.5。実 Relay では起きない）。 |
| 取得失敗（light/en/900） | 警告の帯「The log could not be updated」と「Read the log again」、行は薄い破線。 | 変更なし。 |
| 2a-2 の全画面 | マトリクスが全部通る（横スクロール・はみ出し・重なり・動くアニメ・避ける型）。日本語の折り返しを直したあとも、100% の文字では崩れなし（200% の文字では欠陥 2 が出て直した。7.）。 | 7. を参照。 |

**避ける型の記録。** 計画の Design plan が避けると書いた型（吹き出し、紫のグラデーション、SaaS のカード、大文字ラベル、大きな数字）に当てはまる画面は無い。目で見たほか、マトリクスの測定（`e2e/support/measure.ts` の `defaults`）が、全画面 × 12 組で次を 0 件と確かめる: `text-transform`（大文字化）、外側の影（`box-shadow`。選択の細い帯の内側の影は除く）、`linear-gradient` / `conic-gradient` の背景、ランプ以外の大きな角丸（吹き出し・カード）、28 px を超える文字、Operator ink（`--operator`）が `.fr-slip` と `.fr-provenance` の外で使われていること。この測定が本当に「はい」を返せることは `design-probe.spec.ts`（それぞれの型を 1 つずつ置くと名指しする、正常な要素は名指ししない）が確かめている。Operator ink の色の対比（panel / bg の上で 4.5:1 以上）は `tokens.test.ts` が見る。「モデルが書いたもの以外に使わない」は、上のマトリクスの測定が全画面でテストする（以前は注記だけで、テストは無かった）。

## 7. 監査の結果

- **欠陥 1（直した）: 日本語の行末に短い孤立行が出る。** 拒否された提案の説明（「でし / た。」）、設定の下書きの通知の帯（「ください / さい。」）、アシスタントの注記（「せん。」）。原因は、日本語が文節の切れ目を持たず、ブラウザが 1 文字ずつ折り返せること。`packages/ui/src/components.css` に `html:lang(ja) { word-break: auto-phrase }` を足した（Chromium 119+。それ以外では無視され、従来どおり）。テストを先に書いた: `e2e/tests/ja-wrap.spec.ts`（設定の下書き・拒否された提案・シミュレート済みの 3 画面 × 幅 900 / 1280 で、最後の行の文字数が 6 未満の要素を 0 件と確かめる（最初は 4 だったが、題名の「1 語か 2 語の切れ端」より甘かったので全体レビューのあとで 6 に上げた。修正なし・閾値 4 で 4 件落ち、修正ありで 6 件通り、閾値 6 でも通る））。
- **欠陥 2（直した。欠陥 1 の修正が起こした退行）: 200% の文字で日本語のログ画面が横にはみ出す。** `auto-phrase` は句を 1 つの単位にするので、「リアルタイム更新を一時停止する」のような 1 句のボタンが縮められず、ページが 1376 > 1280 になった。100% の文字のマトリクスと `ja-wrap.spec.ts` は通り、フルスイートの既存テスト（`whole-app.spec.ts` "large text and a narrow window › logs-no-match dark/ja"）だけが落ちた（`auto-phrase` だけで 2 回落ち、外すと通る = RED を確認）。`html:lang(ja)` に `overflow-wrap: anywhere` を足し、句が収まらないときだけ句の中で折る。以後 `whole-app.spec.ts` と `ja-wrap.spec.ts` が通る。
- **欠陥の検出が他に無かった理由の確認。** マトリクスの測定に、避ける型（上）を加えた。これは欠陥を出さなかったので、その測定が効くことを `design-probe.spec.ts` で示した。
- **マトリクスに 3 画面を足した**（`assistant-proposal`、`assistant-proposal-refused`、`settings-proposal-draft`）。全 12 組に加え、axe・キーボード・whole-app の走査も、この画面表（`SCREENS`）を共有するので、提案の面も同じ検査を通る。
- axe（wcag2a / wcag2aa / wcag21aa）: 2a-2 の全画面・全ダイアログに、2b の面（アシスタントの全状態、ハンドオーバーのダイアログ、通知、シミュレート後、ログの窓・フィルター・取得失敗）を加えて、light / dark × ja / en。例外表（`axeSkip`）は 0 件のまま。
- キーボードのみ: 2a-2 の主要フロー（`keyboard.spec.ts`）に加えて、アシスタント（開く → ルート選択 → 質問 → 確認 → 送る → 読む → 閉じる）、提案 → 設定エディタ → 差分 → 保存、シミュレート、ログのフィルターと行移動を、`whole-app.spec.ts` の "the 2b surfaces with the keyboard only ..." と `assistant.spec.ts` が、マウスなしで通す。
- モーション: `prefers-reduced-motion: reduce` で、動くアニメが 0 本（2b の面を含む）。
- 秘密: `watch` フィクスチャが全テストで、キー値・トークンがページ・ストレージ・URL・コンソール・WebSocket・リクエスト本文に出ないことを見る。アシスタントは、実際の `chat` の本文も見る（Review Focus 1）。
- 依存: 新しい npm 依存は 0 件。`NOTICE` / `check:notice` は変更なしで通る。`@frapto/agent-core/browser` は `node:*` を引かない（`browser-import.test.ts` が、ブラウザ向けにバンドルして `node:` と `Buffer` が無いことを確かめる。本番ビルドの `dist` に文字列 `node:` が出るのは、CodeMirror の `{node:...}` というオブジェクトのキーで、import ではない）。

## 8. 再現手順

```sh
pnpm install --frozen-lockfile && node_modules/.bin/prettier --check . && node_modules/.bin/eslint .
pnpm -r typecheck && pnpm -r test && pnpm test:scripts
pnpm gen:api && git diff --exit-code -- packages/api-client/src/generated
pnpm check:pins && pnpm --filter relay-desktop build && pnpm check:notice && pnpm check:bundle && pnpm check:cli-bundle
(cd apps/relay-desktop/src-tauri && cargo test -p relay-link)
PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop e2e          # workers: 2
git diff --stat f5dcdac HEAD -- relay/ spec/ apps/relay-desktop/src-tauri/        # 空であること
```

画面を撮り直す: `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop exec playwright test matrix`。日本語の折り返しだけ: `... playwright test ja-wrap`。最終の数字は、各コマンドの実行結果をタスク報告（`task-15-report.md`）に残した。
