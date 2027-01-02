# Frapto Desktop Phase 4a: followups（未解決の項目と、手動の受け入れ）

計画: `docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a.md`。利用者向けの説明: `docs/desktop.md`。手動の受け入れ項目: `docs/desktop-acceptance.md`。

Phase 4a はチャット画面だけです。ここには、**Phase 4a の終了時点で残っている項目を、消さずに、すべて**書きます（Task 1〜19 のレビューと報告書、Phase 2b の followups から集めました）。「直した」ものは書きません。各項目の末尾の [ ] は、着手したら埋めてください。

## 1. 状態のまとめ

- 実装: ページ（React 19 + Vite、`apps/desktop/src`）、保存の Rust クレート（`apps/desktop/src-tauri/desktop-store`、SQLite）、Tauri シェル（`apps/desktop/src-tauri`、`store_*` 11 個と `relay_*` 3 個のコマンド）。全 20 タスク。
- 検証した範囲（実行して確かめた。環境は Linux x86_64、root、Node 22）:
  - Vitest（jsdom）: T19 の時点でデスクトップ 1005 件（60 ファイル）が通った。
  - `pnpm test:scripts`: T19 の時点で 185 件が通った。
  - Playwright（Chromium）の E2E: T19 の時点で 130 件 × 3 回連続で通った。実 `frapto-relay` と偽の上流プロバイダーを使うが、**Tauri の `invoke` は Node の代役で、保存は `MemoryStore`**。
  - `cargo test`: `desktop-store`（本体 + 契約ベクタ）、シェルの lib（`store_*` の層と Relay の判断の純粋な部分）。`cargo check --locked` と clippy。シェルは Linux（WebKitGTK）でコンパイルとリンクまで。
- **一度も実行していないもの（UNVERIFIED）:**
  1. Tauri アプリの実行そのもの（窓、`tauri dev` / `tauri build`、実 `invoke`、IPC の権限が実行時に効くか）
  2. 実 WebView への CSP の配布と、違反が出ないこと
  3. 実 IME（特に WKWebView の `keyCode 229`）
  4. スクリーンリーダー（VoiceOver / NVDA）
  5. 実際の強制カラー / Windows の高コントラスト（Chromium のエミュレーションだけ）
  6. 実際のブラウザ / OS のズーム（E2E は幅 640 / 320 px のビューポートで代用）
  7. 実 sidecar の起動と終了（環境変数の受け渡し（拒否リスト）、SIGTERM / 強制終了、Windows）
  8. 実 Relay への、実 Origin（`tauri://localhost`）での CORS（E2E は `allowed_origins` に `http://127.0.0.1:4174` を足して確認）
  9. 実 SQLite ファイルでの再起動の回復と 0600 / 0700（Rust のテストは Linux の一時ディレクトリでは確認済み。アプリの実行では未確認）
  10. 日本語の文面のネイティブの読み
  11. 実プロバイダーでの応答の質
  12. Windows と macOS のすべて（コンパイルも含む）
  13. GitHub 上の CI（`desktop-web`、`desktop-e2e`、`desktop-tauri`）: 一度も動いていない。
- 以上は `docs/desktop-acceptance.md` の手順になっています。

## 2. 手動の受け入れ（入口）

`docs/desktop-acceptance.md` を上から順に。古い Phase 2b / 3b の手動項目（実ターミナルの ja / NO_COLOR、IME と tmux、実キーチェーン、bun の単体バイナリでの app-server、root 以外でのサンドボックス）も、その §12 に入口があります。

## 3. 未解決の項目

### 3.1 レビューで残した Minor（Task 1〜9 のレビュー）

- [ ] **M1（Rust のソフト上限とページ側の見積もり）**: DB 全体の上限（256 MiB）を、Rust は SQLite のページ数で数え、TS は文字のバイト数で数える。別々に固定して、契約ベクタでそれぞれ確認しているが、一致はしない。実際に近くまで詰めたときの挙動は、E2E でも実アプリでも未確認。
- [ ] **M8（CSP が広い）**: `connect-src` が、ループバックの**任意のポート**の `http://` と `ws://` を許している（Relay のポートを実行時に見つける設計のため）。`ws://` は Relay の状態イベント（WebSocket）のために残した。`freezePrototype` も設定していない。狭める案: Rust が見つけたポートだけを、実行時に CSP に反映する（Tauri の CSP は起動前に確定するので、設計の見直しが要る）。
- [ ] **M9（タイトルのゼロ幅文字）**: 会話のタイトルに、ゼロ幅の文字（U+200B など）が入りうる。制御文字と bidi は Rust とページの両方で止めているが、ゼロ幅は止めていない。見た目が空のタイトルが作れる。
- [ ] **M10（時刻はページが渡す）**: エントリの時刻は、ページが渡した値を保存する。改ざんされても実害は小さい（ローカルの 1 人用）が、Rust が時刻を付けるほうが筋がよい。
- [ ] **M11（`relay_quit` は誰でも呼べるが、呼び出し元が無い）**: `relay_quit` はページから呼べるコマンドとして capability にある。**`src` と `e2e` のどこにも TS の呼び出しが無い**（T20 で `grep` して確認）。使わないなら capability から外すか、使う画面（終了の操作）を作る。
- [ ] **M12（`kill` を PATH から探す）**: Unix の終了処理が `kill` コマンドを PATH から探して呼ぶ。絶対パス（`/bin/kill`）か、`libc::kill` にする。

### 3.2 レビューで残した Minor（Task 10〜16 のレビュー）

- [ ] **M1（保存の失敗が 3 回報告される）**: 保存に失敗すると、バナー、スクリーンリーダー向けの通知、索引のエラー行の 3 か所に出る。意図した冗長ではなく、ひとつにまとめるべき。
- [ ] **M11（ZWJ / ZWNJ を落としている）**: 表示用のサニタイズ（agent-core の `sanitizeForTerminal`。CLI と共有）が U+200C / U+200D を落とす。絵文字の結合や、一部の言語（ペルシャ語など）の綴りが壊れる。Desktop 専用の表示経路を作る必要があり、**セキュリティの見直しが要る**（bidi の扱いを変えないこと）。
- [ ] **C3 の生き残った変異**: 変異テストで、`stale ? null : createDeps()` のような部分（古くなった世代の結果を捨てる防御）の変異が 1 つ生き残った。防御の二重化のため、動作には影響しない。テストで落とせるようにする。
- [ ] **レイアウトの設計書からのずれ:**
  - 索引の下部に、設計書にある「Relay の状態ランプ」が無い。
  - ルートの選択が、ヘッダー右上ではなく**入力欄の上**にある。
  - 送信キーが無効のときの破線の枠が、「結果不明」の破線と同じ見た目になる。
  - 破線が 5 つの意味（無効、結果不明、ほか）で使われている。

### 3.3 Task 19 で残したもの

- [ ] 長いルート名の `select` が、幅を広げる、または切れる。
- [ ] 索引の長いタイトルは 2 行で切れるが、ツールチップが無い。
- [ ] 会話の台帳を開いたとき、**末尾**が見える位置になる（先頭から読みたい場合は上へスクロールが要る）。
- [ ] 200% / 400% のズームは、ビューポート幅の縮小で代用している。**文字だけの拡大（テキストのみのズーム）には対応していない**（サイズが px のため）。
- [ ] 強制カラーのスクリーンショットは、Chromium のエミュレーションだけ。実 Windows の高コントラストでは見ていない。
- [ ] スクリーンリーダーは動かしていない。`h1` が二重に読まれる可能性は未確認。

### 3.4 そのほかの未解決（Task 1〜20 の報告書から）

**表示と保存**

- [ ] **停止やエラーが、トークンの途中で起きたとき、保留していた末尾が、マスクされずに表示されうる**（agent-core の flush の取り決め）。見えるのは、登録されたトークンの**先頭の一部**だけ。モデルにはトークンは渡らない。agent-core の `createDisplayStream` の `flush` が、途中の文字列を扱うときの契約を決め直す必要がある。
- [ ] 保存した過去のエントリには、**経過時間が無い**。`errorCode` と `truncated` は、そのターンの間だけ生きている（再読み込みすると失われる）。「古いやり取りは送られません」の線は、下限の見積もり（実際はもう少し多く送られないことがある）。
- [ ] 形式に合わない**ルート名は、黙って落とす**。74 文字より長いルート名は、選択肢に出ない。
- [ ] 名前の変更の Enter が、「新しい会話」の作成の待ちの間に、捨てられる。
- [ ] 画面の切り替え（ゲート ↔ チャット）で、`ChatScreen` の状態が失われる。`useChatNav` で軽減したが、完全ではない。
- [ ] `createRunTurnDeps` は、偽の `fetch` を通してだけ検証されている。
- [ ] `dangerouslySetInnerHTML` を禁止する ESLint ルールが無い（AST を走査するテストで代用している）。
- [ ] web（非 Tauri）モードは、会話を**メモリだけ**に置く。
- [ ] E2E の 5xx / 408 は、Playwright 側の差し込み（gateway）で作っている（実 Relay は上流の 5xx を転送しないため）。実アプリでの 504 などの見え方は、未確認。
- [ ] T19 で `@axe-core/playwright` 4.14.1 と `axe-core` 4.14.1 を、開発依存に足した（Relay Desktop と同じピン）。
- [ ] Rust は `auth` のエラーを出さない（`#[allow(dead_code)]`）。ページ側は 401 を見て処理する。

**シェル（Rust）**

- [ ] `remove` のたびに WAL をチェックポイントする（ファイルが多いと重い）。`synchronous` は既定の FULL。
- [ ] single-instance の仕組みが無い。アプリを 2 つ起動すると、同じ DB を 2 つのプロセスが開く（SQLite の WAL が調停するが、挙動は未確認）。
- [ ] `Cargo.lock` の 8 つの推移的な依存が、Relay Desktop より新しいパッチ版になっている。
- [ ] Windows / macOS では、ファイルのモード（0600）は適用できない。Windows はプロファイルの ACL に頼る。
- [ ] 256 KiB の制御文字だらけの応答が、IPC で約 1.5 MiB の JSON になる。実 IPC での動きは未確認。
- [ ] `args: Option<Value>` の、JS からの受け渡し（キー名の変換）が、実 `invoke` で期待どおりかは未確認。
- [ ] `app_data_dir()` の場所が、OS ごとに `docs/desktop.md` のとおりかは未確認（Linux 以外は規則から書いた）。
- [ ] アイコンは、Relay Desktop のものをコピーした**仮のもの**。`identifier`（`dev.frapto.desktop`）も暫定。
- [ ] トレイは無い（D1）。
- [ ] Windows での sidecar の終了は、graceful にできない（強制終了。`relay.json` が残る）。
- [ ] **SIGKILL の限界**: アプリが SIGKILL されると、`owned` の Relay が残ることがある（推測。試していない）。**Phase 4b で app-server（`frapto app-server`）を扱うとき、SIGKILL では、シェルや MCP の子プロセスが残りうる**（3b-1 / 3b-2 で既知の限界。`packages/app-server-protocol/src/docs.test.ts` の文言を参照）。「グループごと kill する」といった緩和策は、書かない。
- [ ] 3b-1 の followups（`docs/superpowers/plans/2026-12-26-frapto-cli-phase-3b-1-followups.md`）の未解決は、そのまま残っている。

**日本語の文面（ネイティブの読みの疑い）**

- [ ] `cord.partial` = 「切断」が、キーの `key.disconnect` = 「切断」と同じ語。別の意味（状態と操作）なので、状態のほうを「途切れ」にする案。
- [ ] `stamp.target` が英語のまま（`target`）。「宛先」「実行先」の案。
- [ ] `fallback.*` が断片的（「切替: レート制限」など）。語調を確かめる。
- [ ] `gate.cord.looking` = 「探索中」と、ボタンの「もう一度探す」（「探索」と「探す」）。
- [ ] 「接続」と「つなぐ」の、2 つの語調が混ざっている。
- [ ] 「文脈」（LLM の context）。「会話の履歴」のほうが自然か。

**フレーク（不安定なテスト。ウォッチする）**

- [ ] agent-core の `trust.test.ts`、`display.test.ts`、`manager.reconnect.process.test.ts`: 負荷が高いときに落ちることがある。単独で実行すると通る。
- [ ] デスクトップの `ConversationIndex` の ja（「英語が残っていない」の検査）が、全体のテストを負荷の中で流したときに**1 回**落ちた（単独と、その後の実行では通った）。
- [ ] T17 の検証 2 の直後に、名前の分からないデスクトップの単体テストが **1 回**落ちた（その後 3 回連続で通った。どれかは記録していない）。
- [ ] 再現したら、テスト名と、そのときの負荷（同時に動いているもの）を書き留めること。

**Phase 2b（Relay Desktop）から持ち越す未解決**（`docs/superpowers/plans/2026-12-28-relay-phase-2b-desktop-polish-followups.md` の §3 と §5 に詳細）

- [ ] Relay Desktop の E2E に、`waitForTimeout`（固定の待ち）が **13 か所・9 ファイル**に残っている（routes-edit 4、whole-app 2、ui-gallery 1、routes 1、simulate 1、config 1、keys 1、`support/audit.ts` 1、`support/app.ts` 1）。`apps/desktop` の E2E には無い。この Phase では `apps/relay-desktop` を凍結していたので触っていない。
- [ ] 2b のフレーク: relay-desktop の `logs-scrubber.spec.ts`。
- [ ] アシスタントの項目: 401 の更新で `chat` の POST が再送される（api-client）、提案から削除ができない、リダクターの過剰な伏せ、複数行 TOML が伏せられる、形の伏せが英数字の隣では効かない、キャンセルがページの待ちを切るだけ、ほか（2b の §3 に一覧）。
- [ ] 2a-2 の画面が、ピアの文字列をまだそのまま表示する（閉じた一覧が `i18n/peerText.test.ts` にある）。
- [ ] スコープ外にしたもの: 使用量のグラフ、モデル画面、自動起動 / 自動更新、**サードパーティのライセンス全文の同梱（v1.0 までのリリースブロッカー）**、Go 側の followups、暫定の `identifier`。

- [ ] **環境変数の許可リスト化を検討する（実 Relay での確認が必要）**: sidecar の起動は `env_clear()` のあと、`FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN` **以外の環境変数をすべて戻す拒否リスト**（`relay.rs` の `inherit_env`）。プロバイダーのキー、クラウドの認証情報、プロキシの設定は sidecar に渡る（Relay が使うものもあるため）。必要な名前だけの許可リストにすると、Relay が依存する変数（`HOME`、`XDG_*`、プロキシ、プロバイダーのキー、Windows の `SystemRoot` など）を落として動かなくなるおそれがあり、**実 Relay での確認なしには変えられない**。`docs/desktop.md` と受け入れチェックリストは、この実際の挙動に合わせて直した（T20 レビュー I3）。
- [ ] **秘密情報の走査の限界**（`e2e/support/secrets.ts` の `watchContext` のコメントが正）: 暗号化・ハッシュ化・分割された秘密、接続していない `<a download>`、`execCommand('copy')`、ドラッグ、印刷、service worker のスクリプト、`EventSource` の本文（ネットワーク層では見ていない）、`frl_` の後ろが 16 文字未満の切れ端は見えない。入力中のフィールドは最後のスナップショットだけ。`fetch` のレスポンス本文は届く順に記録するが、チャットのストリームは、モデルにトークンを言わせるテスト（`chatStreamMayEcho()`）でだけ外している。「プラントした漏えいを見つける」ことは `secrets.spec.ts` の対照テスト（スナップショット 10、記録 20、ストリーム 1）で示しているが、これは見つからない形が無いことの証明ではない。
- [ ] **固定の待ちの走査（`e2e/no-fixed-sleeps.test.ts`）の限界**: 静的な走査は、名前・ブラケット・別名・分割代入・`timers` の import・文字列の中のタイマー・`eval` / `Function`・`waitUntil` / `waitForLoadState` の非リテラルまで見る（迂回 30 例以上のテストつき。旧い走査では 33 件が失敗することを確認済み）。**見えないもの**: `Reflect.get(globalThis, ...)`、`globalThis` の別名（`const g = globalThis; g.setTimeout`）、変数の `import()`、マイクロタスクの空回し、時計を読まないビジー・ループ、別パッケージの中のタイマー。`packages/relay-testkit` には 40 か所のタイマー / 時計の使用があり（偽の上流の停止、Relay の起動待ち）、走査の対象外（テストの待ちではなく、テストキットの仕組みのため）。`src-tauri/*.test.mjs`、`playwright.config.ts`、`vitest.config.ts` は対象に入れた。
- [ ] **変異テストの生き残り（同値、または別のテストで守るもの）**: (a) Composer の「同期で下書きを戻す」枝は、`session.send` が常に非同期なので到達できない（同値の変異）。非同期の失敗で戻す枝は `switch.spec.ts` が守る。(b) `unknown-no-502`（結果不明のとき 502 を出さない）は同値。(c) `context-includes-unknown`: 結果不明の答えは本文が空で、文脈の絞り込みがどのみち落とすので、E2E では見えない（単体テストだけが守る）。
- [ ] **E2E で未確認の流れ**: Relay が**ストリームの途中で死ぬ**場合と、`finish_reason: error` の終わり方は、E2E にない（単体テストと、途中切断のシナリオが近い所を守る）。T19 の「強制カラーの cord-paper の修正」には単独の RED が無い（progress.md の T19 に記載。後から視覚の検査が守っている）。T8 の「形の検査より先にガードを置く」の注意は、そのまま残る。
- [ ] **レビュー（T17-20）の Minor の扱い**: progress.md の M1〜M13 と、この文書の M 番号（3.1 / 3.2）は別の番号付けなので混同しないこと。このラウンドで直した: 0700 の注記、`reveal()` の箇所の数、`tauri dev` の CSP の推測、空の `e2e/scratch`。**直していない**: CI の細かい指摘（M5。実 CI で見るまで決めない）、`shell.ts` の eslint-disable 1 か所（M8。Node 側の代役の型のため）、未使用かもしれない export（M11。`ts-prune` 相当を入れていない）、`postData()` が 2 進のリクエスト本文を `null` と読むこと（M12。走査はテキストの本文だけを見ると上に書いた）、M4 / M9 / M10（価値に対して大きいので次の機会）。

### 3.5 ライセンスと配布

- [ ] **ライセンスの全文の同梱**: `NOTICE` にフォントと SQLite / rusqlite / libsqlite3-sys の記載は追加した（T20）が、Rust クレートのライセンス全文の収集と検査は、Relay Desktop と同様にまだ無い。リリース前に必要。
- [ ] Desktop のリリースの仕組み（インストーラー、署名、チェックサム、公開）が無い。未署名の配布の案内は `docs/desktop.md` にある（OS の画面の文言は実機で未確認）。
- [ ] 自動更新、自動起動は無い。

### 3.6 次の段階（4a-2 と、それ以降）

- [ ] **4a-2（チャット画面の追加機能）**: 添付、`/image`、`/video`、検索のトグル、コードの構文ハイライト、コピーボタン、`provider/model` の自由入力、プロバイダー設定ウィザード。
- [ ] **会話の暗号化**: 今は平文（D12）。キーチェーンでの鍵管理、鍵の紛失時の扱い、暗号化したまま削除できること、が要る。
- [ ] **会話のエクスポート**（JSON / Markdown）。今は無い（保存が平文のまま、持ち出す手段も無い）。
- [ ] **接続のコードの共有パッケージ化（D13）**: 次のものが Relay Desktop と重複している。`parseLoopbackUrl`、`i18n/index.ts`、`prefs.ts`、`announcer.ts`、`Theme.tsx`、接続状態のリデューサー。`packages/` に共通化する。
- [ ] **Relay 側のキャンセル**: 今の「切断」はページ側の待ちを切るだけで、Relay と上流は処理を続け、課金されうる。Relay に、リクエストを中止する手段（接続を閉じたら上流も止める、または明示的な cancel）が作れるか。Go と `spec/` は Phase 4a では凍結していたので、次の Go 側のフェーズで検討する。
- [ ] **Phase 4b**: コーディング画面と `frapto app-server` の統合（承認、サンドボックス、SIGKILL の限界の扱い）。

## 4. Review Focus（次にレビューするときに見る所）

| 見る所                                       | 場所                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| 結果不明を自動で再送しない                   | `apps/desktop/src/chat/`（`runTurn.ts`、`errors.ts`）、E2E の 504 / 502 / 408 / ネットワーク断 |
| トークンを開く所が限られている             | `Connection::to_json`（Rust）、`packages/relay-client/src/chatCore.ts` の `authHeaders`、`src/app/tokenReads.scan.test.ts`、E2E の秘密情報の走査 |
| モデルの出力が文字としてだけ描かれる         | `features/ledger/AnswerText.tsx`、`miniMarkdown.ts`、`dangerouslySetInnerHTML` を走査するテスト（`*.design.test.ts`）                   |
| ページが SQL / パスを渡せない                | `capabilities/default.json`、`capabilities.test.mjs`、`commands/store.rs` の `guard`  |
| 上限が TS と Rust で揃っている               | `store/types.ts` の limits、`desktop-store/src/caps.rs`、契約ベクタ                    |
| 削除がファイルに痕跡を残さない               | `desktop-store/src/tests.rs`（`a_removed_conversation_leaves_no_text_in_the_files` ほか） |
| CSP が 1 か所から出ている                    | `apps/desktop/csp.ts`、`csp.test.ts`、`tauri.conf.json`                               |

## 5. 再現コマンド（リポジトリのルートで）

```sh
rm -rf packages/*/.vitest apps/*/.vitest
pnpm lint; echo $?
node_modules/.bin/prettier --check .; echo $?
pnpm -r typecheck; echo $?
pnpm --filter frapto-desktop test; echo $?
pnpm check:pins; echo $?
pnpm gen:check; echo $?
pnpm check:notice; echo $?
pnpm test:scripts; echo $?                 # /tmp/no-gallery-* が残ることがある。消す
pnpm --filter frapto-desktop build && pnpm check:bundle:desktop && pnpm check:notice:desktop
node apps/desktop/scripts/prepare-sidecar.mjs && pnpm check:shell:desktop
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p desktop-store
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p frapto-desktop
pnpm --filter frapto-desktop e2e           # CPU を使う。HOME / TMPDIR を /tmp の外にして実行した
```

- E2E は重いので、負荷のある機械では `--workers=2 --trace off`（`playwright.config.ts` の既定）のまま、1 回ずつ流す。
- `rtk` で出力が縮められる環境では、終了コードを `; echo $?` で確認し、出力が使えなければ `rtk bypass <コマンド>` で流す。
- 止めてしまった E2E は、`:4174` の `vite preview` と `/tmp/frapto-e2e-*` を残すことがある。自分が起動したものだけを止める。
