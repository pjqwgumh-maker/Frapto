# Phase 2a-2（Relay Desktop の Web UI）followups

計画: `2026-12-20-relay-phase-2a-2-desktop-ui.md`。使い方・セキュリティモデル・署名なし配布の README 雛形: `docs/relay-desktop.md`。

> Phase 2b（2026-12-28）で解消した項目には取り消し線と参照を入れた。残りと 2b の新しい持ち越しは `2026-12-28-relay-phase-2b-desktop-polish-followups.md`。

## 1. 状態の要約

- ページ側（`apps/relay-desktop` の React）は、実 `frapto-relay` バイナリ（`fake` プロバイダー）に対して機械検証済み。Vitest、Playwright、axe、キーボードのみの主要フロー、全画面 × 12 組 × 3 幅のマトリクスを含む。
- **Tauri シェル（`apps/relay-desktop/src-tauri`）は、アプリとしてビルド（`tauri build`）も実行も一度もしていない。ランタイムは UNVERIFIED。** コンパイルは確かめた: `relay-link` の `cargo test`（41 + 実 Relay 1）、Linux x86_64 ホストでの `cargo check --locked`（WebKitGTK の dev パッケージを入れたあと。`cfg(unix)` のコードを含む。`pnpm check:shell`）、`x86_64-pc-windows-gnu` への `cargo check`。**windows-gnu のチェックは `cfg(unix)` のコードをコンパイルしない**（以前の記述は windows-gnu だけを頼りにして、Unix の `use` 重複 E0252 を見逃した。修正済み）。`x86_64-apple-darwin` は Apple SDK が無くこの環境ではチェックできず、`cfg(target_os = "macos")` のコードは未コンパイル。アプリとしての実ビルドと実行は CI（`desktop.yml` の `tauri` ジョブ。先頭で `pnpm check:shell` も走る）と下の手動受け入れで確かめる。
- Go のコードに差分は無い（`git diff --stat 25ca666 HEAD -- relay/ spec/` が空。`25ca666` は Phase 2a-1 の最終コミット）。

### CI の結果の欄（Tauri）

| ジョブ                              | 結果                |
| ----------------------------------- | ------------------- |
| `desktop.yml` `tauri` (Linux)       | 未実行（結果を記入） |
| `desktop.yml` `tauri` (macOS)       | 未実行（結果を記入） |
| `desktop.yml` `tauri` (Windows)     | 未実行（結果を記入） |

## 2. 手動受け入れチェックリスト（実 OS・実キーチェーン・実 WebView。自動テストの対象外）

結果をここに追記する。Tauri に関わる項目はすべて **UNVERIFIED**（未実施）。

- [ ] **Tauri 実ビルド** — UNVERIFIED。CI のマトリクスが緑であることに加えて、各 OS で `pnpm --filter relay-desktop exec tauri build` が通り、インストーラーから起動できる。Windows 11（WebView2）、macOS（WKWebView。署名なしの警告の開き方が README の通り）、Linux（WebKitGTK。`.AppImage` / `.deb`）。
- [ ] **sidecar** — UNVERIFIED。Relay 未起動でアプリを開くと `frapto-relay serve` が起動してダッシュボードが開く。別の Relay が動いているとアタッチし、自分では起動しない。ウィンドウを閉じても Relay が動き続け、トレイの「終了」で自分で起動した Relay だけが止まる。Windows の終了は強制終了（既知、下の RELAY 項目）。
- [ ] **トークンの受け渡し** — UNVERIFIED。開発者ツール（デバッグビルド）で、トークンが URL・`localStorage`・`sessionStorage`・コンソールに無い。`relay token rotate` で WebSocket が切れ、アプリが `relay.json` を再読込して復帰する。
- [ ] **実キーチェーン** — UNVERIFIED。macOS Keychain / Windows Credential Manager / Linux Secret Service で、キー追加 → 一覧のマスク（末尾 4 文字）→ 実プロバイダーで「接続を確かめる」が OK。キーチェーンがロック中は 504 の案内が出てアプリが固まらない。Secret Service が無い Linux では `file` バックエンドの案内。
- [ ] **CSP / WebView** — UNVERIFIED。WebView のコンソールに CSP 違反が無い。`tauri://localhost`（macOS / Linux）と `http://tauri.localhost`（Windows）の両方の Origin で REST と WebSocket が通る。
- [ ] **フォント / 日本語** — UNVERIFIED。3 OS で Schibsted Grotesk と Martian Mono が表示され、日本語は OS のゴシックにフォールバックして字形・行間が崩れない。オフラインで見た目が変わらない。
- [ ] **ダーク / ライト / モーション** — UNVERIFIED。OS の外観設定と `prefers-reduced-motion` に従う（ブラウザでの `reduce` 時にアニメが 0 本であることは自動検証済み）。
- [ ] **スクリーンリーダー** — 未実施。NVDA（Windows）または VoiceOver（macOS）で、ランプのラベル、パッチ盤の並べ替えの読み上げ、ダイアログのフォーカスが妥当。
- [ ] **接続断** — UNVERIFIED（Tauri 側）。ネットワーク無効化・Relay の強制終了・スリープ復帰のそれぞれで、バナーと古い表示が出て、復帰後に自動で取り直す。
- [ ] **実 Relay（実プロバイダーのキー）** — 未実施。ルートの並べ替え → 保存 → 実リクエストの試行順が変わることを「ログ」で確認。手編集した設定（コメント付き）を設定エディタで TOML 保存してコメントが残る。
- [ ] **終了・再読込ガード** — UNVERIFIED。経路は Web モードで Tauri 代役シム + F5 により自動検証済み（`QuitGuard` の再読込ダイアログ）。実際の Cmd+Q / トレイ「終了」の往復は未検証。

## 3. Relay 側の followups（Go はこのフェーズでは凍結。別タスク）

1. `Access-Control-Expose-Headers`（`relay/internal/server/middleware.go`）に `X-Frapto-Warning` が無い。`GET /config`（TOML）が認証情報リテラルを検出したときに送るヘッダーを、ブラウザのページは読めない。UI は本文を自前で走査して警告を出している（`features/config/literals.ts`）。リストに足せばヘッダーも併用される。
2. API でのキー追加・削除はイベントを出さない（`key.state_changed` / `config.reloaded` のみ）。別ウィンドウや CLI でのキー追加が、開いている Keys 画面にライブで反映されない。
3. JSON モードで保存すると、Relay が `config.toml` を再エンコードしてゼロ値（例: ターゲットの `max_daily_usd = 0.0`）を書き足す。UI 側はベースラインを再読込したファイルに合わせる対処済み（U1）。根本の解決は Relay が書き出しを正規化すること。
4. Windows の graceful stop が無い。Admin API に停止要求が無く、Windows のシェルは相手を即座に kill する（古い `relay.json` が残る）。Relay 側の停止の仕組みが要る。
5. `frapto-relay serve` に `--mode desktop` フラグが無い（spec §6.1 の記述との差）。常に `mode = "daemon"` で書く。画面の「モード」は `health/deep` の値をそのまま表示している。
6. 許可されていない Origin のリクエストは、CORS ヘッダーなしの 403（`forbidden_origin`）になり、ブラウザからはネットワークエラーに見える。UI は no-cors の探りを入れて理由を `origin` にしている（U3）が、Relay 側がブラウザに読める形で理由を返せるとより明確になる。
7. 設定ファイルが壊れている間、`/routes` `/providers` `/keys` は 422 `invalid_config` を返す（実行中の設定でチャットは動く。`/config` は 200 で `valid=false`）。UI は Routes / Providers / Keys に加えて、このタスクで Dashboard と初回セットアップにも `invalid_config` 用の表示を入れた（`ReadErrorState`）。Relay が壊れたファイルの間も一覧を返せるなら、UI はもっと自然に動く。
8. SIGKILL のあと、古い `relay.json` が残る。UI は `auth_failed` / `relay_missing` のゲートで処理済み（テストあり）。Relay が起動時に確実に上書き・削除すれば紛らわしさが減る。
9. 手動（Web）モードは、Relay の再起動・トークンのローテーションを越えられない（起動ごとに新しいトークン）。設計どおり。Tauri モードは `relay.json` を再読込して復帰する。

## 4. UI の持ち越し（progress.md の未解決の軽微な点を含む）

- ~~折り返したストリップでの Up / Down 矢印の移動（Task 6）。~~ 2b で対応済み: `neighborInWrap`（純粋関数）で、折り返した行をまたぐ Up / Down を `TickStrip` に実装（`neighborInWrap` と `TickStrip` のテスト。2b Task 2）。
- ~~プロバイダー 0 件のときの空状態のボタンが 2 つ並ぶ。~~ 2b で対応済み: 空状態の操作は 1 つ（「最初のプロバイダーを追加」）。E2E で ja / 900 の 1 つの主操作とはみ出しなしを確認（2b Task 2）。
- ~~プロバイダー削除の 412 が汎用バナーで、競合ダイアログではない（Task 8）。~~ 対応済み: 412 で一覧を読み直し、現在の版を取得して競合ダイアログ（`PreconditionConflict`）を出す。既に消えていれば「もうありません」と言う。`ProvidersScreen.test.tsx` の `delete outcomes` が確かめている。
- 実 `auth_failed` のゲート入れ替えの E2E が無い（Task 10。手動モードのトークン拒否ゲートは画面として撮影・axe 済み）。
- ~~`aria-live` の二重アナウンス（Task 10）。~~ 2b で対応済み: アナウンサーを 1 つに統合（`app/live/announcer.ts`、`#root` の外の 1 つの polite 領域）。`liveRegions.scan.test.ts` がライブ領域の数を固定し、`whole-app.spec.ts` "one announcer" が実挙動を見る（2b Task 1 と 14）。
- IME の実機検証、WebKit / WebView2 での検証、複数行文字列のハイライトが行ごと（Task 11）。
- 原点の探り（origin probe）は、そのポートで何かが応答すれば「Relay answered」になる。Relay 以外のサービスでも同じ（`docs/relay-desktop.md` の注記）。
- ~~Providers の編集画面はローカル state。~~ 対応済み: フォームの下書きを接続ゲートより上のストア（`providerStore`）に置き、ラックでの移動と「Back」で未保存なら確認を出し、F5 / Quit のガード（`useUnsavedWork`）にも数える。別の Relay につなぎ直すと、Routes / 設定 / Providers の下書きを破棄する（同じ Relay でトークンだけ変えた場合は残す）。
- イベントによる再取得: `health` と `logs` は、1 秒に 1 回まで（最後のイベントは待ったあとに必ず読む）。ほかのキーは 150 ms の合流のまま。それでも大量のリクエストがある Relay では、`GET /health/deep` と `GET /logs` が毎秒走る。Relay 側にまとめて通知する仕組みがあれば置き換えられる。
- ~~ダッシュボードは、キーが 1 つだけで休止中のプロバイダーを「Unreachable」と表示する。~~ 2b で対応済み: すべてのキーが休止中のプロバイダーは半丸ランプと「Paused / 休止中」（`dashboard.lamp.paused`）。ラックも同じ判定（`onlyPaused`）を共有（2b Task 1）。
- ~~ダッシュボードの「編集した設定が無効です」バナーに、設定エディタへのリンクが無い。~~ 2b で対応済み: バナーに「設定エディターを開く」リンク（`dashboard.sync.action`）（2b Task 1。`a11y-2b.spec.ts` が撮影）。
- ~~Dialog の背景は inert ではない。~~ 2b で対応済み: ダイアログが開くとアプリのルートが `inert`（入れ子も数える）。`packages/ui` の Dialog のテストと `a11y-2b.spec.ts` "behind an open dialog nothing can be reached with Tab and the app root is inert"。実スクリーンリーダーの仮想カーソルは UNVERIFIED（2b の followups 2.）。
- ~~アプリ内の「再試行」は、Relay を kill したあとも「古い表示」のままで、`relay_missing` のゲートへは再読込するまで移らない。~~ 2b で対応済み: 再試行が続けて 2 回、読み直しに失敗するとゲート（`relay_missing`）へ移る。E2E: Relay を kill して `relay.json` を消し、「もう一度」2 回 → ゲート（2b Task 2）。
- 設定エディタ: CodeMirror は行を仮想化するので、ブラウザ標準の Ctrl+End / Ctrl+A は描画済みの行までしか効かない。このタスクで文書全体の選択・移動キー（Ctrl/Cmd+Home/End、Cmd+↑/↓、Ctrl/Cmd+A、Shift 付き）を `Editor.tsx` に実装した（`@codemirror/commands` は依存に無いため自前）。範囲選択の実機 IME 検証は未実施。
- ~~初回セットアップで 422 `invalid_config` のとき、画面上部に区切り線だけが出る。~~ 2b で対応済み: `EmptyState` の `rule` と `ReadErrorState` の `divider` で線を消した（2b Task 1）。

- **リリースブロッカー（Phase 2 / v1.0 の配布まで）: 第三者ライセンス文の同梱。** いまの `NOTICE` と `check:notice` が扱うのはフォント（OFL）だけ。配布物に入る JS 依存（React、TanStack Query、dnd-kit、CodeMirror、i18next、react-router など、すべて MIT / Apache-2.0 系）と Rust 依存（Tauri 一式）のライセンス文・著作権表示は、まだバンドルに含まれない。署名つき配布の前に、バンドルの依存一覧からライセンス文を集めて同梱する仕組み（と、その検査）が要る。v0.x の署名なしプレビューでは範囲外。
- `tauri.conf.json` の `identifier`（`dev.frapto.relay-desktop`）は仮。ドメインを確保するか、使わない形に決めてから変える（変えるとキーチェーンや保存先が別になる）。
- `tauri dev` のページの origin は `http://127.0.0.1:5173`（`devUrl` を Vite の bind に合わせた）。Relay の `allowed_origins` にはこれを足す。

## 5. 既知の不安定なテスト（flake）

- ポインターのドラッグ（`patchbay.spec.ts` "dragging with the pointer reorders and saves"）: フルスイートの負荷下で 6 回中 2 回失敗していた（Task 15 時点）。原因は、行の位置が確定する前（フォント読み込み・レイアウト）に座標を測っていたこと、保存完了の待ち時間が短かったこと、dnd-kit の測定を固定 150 ms の `waitForTimeout` で待っていたこと。今回、`document.fonts.ready` と `requestAnimationFrame` 2 回で位置の確定を待つ `settled()` に置き換え、固定スリープを無くした。結果: 単独で 10 回連続（ポインター + キーボードの両方、20/20）、`--workers=2` で 10 回連続（ポインター 3 ファイル分 30/30）通過。
- Playwright のフィクスチャ `watch` の終了処理で、`context.cookies()`（`Storage.getCookies`）が応答せず、テストが 180 秒のタイムアウトまで固まることがあった（約 40 回に 1 回、2 ワーカー負荷下。マトリクスと a11y で別々の画面に出た）。原因は Chromium / CDP 側と見ており、特定できていない。`e2e/support/secrets.ts` で 20 秒で打ち切り、各フレームの `document.cookie` の走査（同じファイルの上のほう）に任せる形にした。スクリプトが設定できる Cookie はそれで網羅される。
- 同じポインターのドラッグのテストが、このタスクの 3 回目のフルスイート（268 / 269）で 1 回だけ失敗した: ドラッグと並べ替えは成功して「Unsaved changes」が出たが、そのあとの「Save route order」のクリックが保存に結びつかず（エラー表示なし）、10 秒待っても「Saved」が出なかった。単独で 40 回（5 ワーカー）、2 ワーカーで 30 回は再現しなかった。**原因は未特定**（クリックの取りこぼしか、保存直前の状態の競合か。`useRouteEditor.save` のコードを読んだ範囲では未解決のまま止まる経路は見つからなかった）。テストは、画面がまだ「未保存」なら保存を押し直す（最大 20 秒）形にして、失敗を隠さず記録に残した。再発した場合は、保存の押下からの経過（`status` の遷移）をトレースして切り分ける。
- マトリクスの各ステップは 45 秒で止まって名前を出す（どこで固まったかが分かるように）。

## 6. 画面ごとの批評（目で見た記録）

撮影: `pnpm --filter relay-desktop exec playwright test matrix`（`apps/relay-desktop/e2e/__shots__/audit-<画面>-<theme>-<lang>-<幅>.png`、コミットしない）。31 画面（ダイアログ・ゲート・エラー状態を含む）× light/dark × ja/en × 900/1280/1600 の 372 枚。全部を機械で測り（横スクロール、はみ出し、重なり、動いているアニメ）、そのうえで次の画面・組み合わせを実際に開いて見た: Dashboard（light/en/1280、dark/ja/900、ほか 2 組）、初回セットアップ、設定が壊れた状態（取得時・編集中）、Providers（一覧・追加・編集）、Keys（一覧・追加・削除）、Routes（一覧・競合）、Settings（差分つき）、Logs（一覧・詳細）、Test（空・応答後）、接続ゲート 3 種、接続断。

語彙（ラック・パッチ盤・ストリップ・ランプ・コード）: ラックは全画面で同じ位置に同じ形（左端の細い帯、項目の下にランプ）。ランプは「形 + ラベル」で、色だけに頼らない（正常 = 丸、休止中 = 半丸、接続できない = マイナス丸、無効 = 白抜き、未解決 = 点線）。ストリップはダッシュボードの目盛りとログの左端の印で同じ形（`|` 成功、`Y` フォールバック、`x` 失敗）。コード（ケーブル）はパッチ盤の接続線と、ゲートの上の端子つきの線。UI デザイン計画の「5. 見直し」の 6 つの罠（クリームとセリフ体、黒 + ネオン、新聞風、同サイズのカード + 影、全部大文字のラベル、大きな数字）には、どの画面も当てはまらない。

| 画面 | 見たこと | 直したこと / 残したこと |
| --- | --- | --- |
| Dashboard | 目盛り・凡例・詳細・キー表・ルートの順で、上から読める。長いプロバイダー名は表の 1 行に収まり、長いキー名は折り返す（ja の 900 でも読める）。ランプは起動時に順に点く。 | 撮影前の待ちが短く、起動中の暗いランプが写っていた（900 ms に延長。画面の欠陥ではなく撮影側）。ja の環境変数名 `FRAPTO_E2E_AUDIT_MISSING` が 900 幅で 2 行に割れる（等幅の長い 1 語の折り返し。意図どおり）。 |
| 初回セットアップ | 4 つの段が縦のコードでつながる。次の一歩にだけ操作がある。ja も収まる。 | 変更なし。 |
| 設定が壊れた状態 | 取得時は「Relay's config file has a problem」+ 設定エディタへのリンク + 再確認。編集中は黄の帯のバナー。 | 取得時の汎用エラーを `invalid_config` 用の表示へ直した（`FirstRun`、`TickStrip`、`KeyLampTable`。テスト付き）。バナーに設定エディタへのリンクが無いのは残した。 |
| Providers | 行ごとに左にランプ、中央に名前と種別とキーのチップ、右に操作。長い名前は省略せずに折り返す。追加・編集は同じ形のフォーム。 | 変更なし。 |
| Keys | マスクされた末尾 4 文字のチップ、状態ランプ、操作。未解決の環境変数・無効・休止中がそれぞれ別の形で出る。 | 変更なし。 |
| Routes | ラックとパッチ盤。ジャックの並び、コード、ランプ。長いルート名は省略して `title` で全文。900 でも重ならない。競合ダイアログは 2 列で比較できる。 | 競合ダイアログは 900 の高さを超えるが、ダイアログ内でスクロールする（フルページ撮影で下が切れて見えるのは撮影の都合）。 |
| Settings | TOML / JSON の切り替え、状態、保存。エディタは行番号つき。右（広いとき）か下に検証と差分。 | 長い設定で Ctrl+End・貼り付けが途中に入る不具合をテストで見つけて直した（上の「文書全体のキー」）。 |
| Logs | 一覧と詳細が並ぶ（広いとき）。失敗の行は理由を行内に出す。ja の列は崩れない。900 では行が縦に積まれて長くなる。 | 変更なし。900 の縦積みは読めるので残した。 |
| Test | 質問、ルート、送信。結果は「応答したターゲット」「経路」「ログで開く」。 | 変更なし。 |
| ゲート（手動 / トークン拒否 / Relay が見つからない） | 左端から端子で終わるコードが見出しを導く。フォームは 1 列。ja で折り返しても崩れない。 | 変更なし。 |
| 接続断 | 帯のバナー、ラックのランプが灰色（古い表示）、「再試行」。 | 変更なし。 |

直す必要のある欠陥（はみ出し、ja の欠け、コントラスト、空状態の不統一）は、機械の測定でも目視でも他に見つからなかった。省略している名前はすべて `title` に全文を持つ（設計として許容、数だけ数える）。

## 7. 監査の結果

- axe（wcag2a / wcag2aa / wcag21aa）: 全画面・全ダイアログ（初回セットアップ、競合、終了 / 再読込のガード、ゲートを含む）を light/en、dark/ja、dark/en、light/ja で実行。例外表は `e2e/support/audit.ts` の `axeSkip`（理由つき）に 1 か所だけ置く。現在の例外は 0 件。
- キーボードのみ: 初回セットアップ → キー追加 → プロバイダー追加 → ルート作成と 2 つ目のターゲット → 並べ替え → 保存 → テストチャットを、マウスを使わず Tab / Enter / 文字入力だけで完了。通った操作部品すべてでフォーカスリングが 2px 以上。ダイアログは Tab / Shift+Tab がダイアログ内に留まり、Esc で閉じ、フォーカスが `body` に落ちない。
- モーション: `prefers-reduced-motion: reduce` で、全 app 画面で動いているアニメが 0 本。
- 秘密: すべてのテストの `watch` が、キー値・トークンがページ・ストレージ・URL・コンソール・WebSocket・リクエストに出ないことと、CSP 違反 0、ページエラー 0 を見る。

## 8. GitHub Actions のピン留め

- `desktop.yml`: `checkout`（v4.3.1）、`setup-go`（v5.5.0）、`pnpm/action-setup`（v4.3.0）、`setup-node`（v4.4.0）、`upload-artifact`（v4.6.2）はコミット SHA でピン留め済み。`dtolnay/rust-toolchain` は stable ブランチの 2026-12-25 時点の SHA（`e3de266d830a87de7ef0d2a8fd0427848d6e58f1`）で、`with: toolchain: stable` を足した。SHA は `git ls-remote https://github.com/<owner>/<repo>` で実在を確かめたもの。
- `release.yml`: 以前からピン留め済み。
- **`relay.yml`（このフェーズでは触らない）はまだタグ指定**: `actions/checkout@v4`、`actions/setup-go@v5`、`golangci/golangci-lint-action@v8`。次に Relay の CI を触るとき、次のコミットに置き換えられる（`git ls-remote` で確認済み）: checkout v4 = `11d5960a326750d5838078e36cf38b85af677262`（v4.4.0）、setup-go v5 = `40f1582b2485089dde7abd97c1529aa768e1baff`（v5.6.0）、golangci-lint-action v8 = `4afd733a84b1f43292c63897423277bb7f4313a9`（v8.0.0）。

## 9. 範囲外（枠だけ。機能としては入っていない）

| 項目 | 状態 |
| --- | --- |
| AI アシスタント UI | ~~枠だけ。~~ 2b で実装済み（確認してから送る、返信の解析、提案の検査、設定エディタの下書きへの受け渡し）。`AssistantSafeKey` / `toAssistantSafeKey` は文脈パックが使う。仕様と限界: `docs/relay-desktop.md`、`2026-12-28-relay-phase-2b-desktop-polish-followups.md`。 |
| シミュレーター | ~~枠だけ。~~ 2b で実装済み（ドライラン。上流を呼ばない。`simulate-real.spec.ts`）。 |
| 利用量グラフ | ラックの「Usage」は無効項目。 |
| モデル一覧 | ラックの「Models」は無効項目。 |
| 自動起動 | 無し。 |
| 自動アップデート | 無し。 |

## 10. 実装の結果の欄（このタスクの検証）

最終の数字は `.superpowers` 外のこの文書には載せず、各コマンドの実行結果をタスク報告に残した。ここには再現手順だけを書く。

```sh
pnpm install --frozen-lockfile && node_modules/.bin/prettier --check . && node_modules/.bin/eslint .
pnpm -r typecheck && pnpm -r test && pnpm test:scripts
pnpm gen:api && git diff --exit-code -- packages
pnpm --filter relay-desktop build && pnpm check:notice
(cd apps/relay-desktop/src-tauri && cargo test -p relay-link)
PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop e2e   # workers: 2
git diff --stat 25ca666 HEAD -- relay/ spec/                                 # 空であること
```
