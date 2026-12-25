# Frapto Relay Phase 2a-2（Relay Desktop の Web UI）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **UI タスクの実装者への必須事項（ユーザー指示・メモリ規則）:** 「Frapto の UI は凝る」。**UI を書く各タスクの実装者は、最初に `frontend-design:frontend-design` スキルを Skill ツールで起動し、その手順（美的方向 → 既定の型との照合 → 実装 → 自分の目で批評）に従う。** 方向づけはすでに `docs/superpowers/specs/2026-12-19-relay-desktop-ui-design.md`（以下「UI デザイン計画」）で決定・見直し済みで、**拘束力がある**（配色・書体・形・パッチ盤・ラック・動き・文言）。実装者は方向を作り直さず、その枠の中で細部（間隔・曲線・アイコン・マイクロインタラクション）を凝る。各タスクの末尾の「スクリーンショット批評」は省略不可（下の「共通 UI 手順」）。

**Goal:** Phase 2a-1 で完成した Admin API（`spec/admin-api.openapi.yaml`）を消費する Relay Desktop の **Web UI**（React + TypeScript + Tailwind）を pnpm モノレポに作り、`frapto-relay`（実バイナリ + `fake` プロバイダー）に対する Playwright E2E で、spec §13 Phase 2 の完了条件の GUI 版（ターミナルを開かずに、キー登録 → プロバイダー作成 → ルート作成 → テストチャット → フォールバックの確認）を機械的に検証する。Tauri 2 の殻（sidecar の起動・アタッチ、`relay.json` のトークン受け渡し、CSP、capabilities）も書くが、**この環境では WebKit / GTK が無くビルドも実行もできないため「未検証」と明示し、CI の 3 OS ビルドに検証を委ねる**。

**Architecture:** 層は 3 つ。(1) `packages/api-client`: OpenAPI から `openapi-typescript` で生成した型 + 薄い型付き `fetch` + 再接続つき WebSocket クライアント（UI 非依存・トークンは閉包の中だけ）。(2) `packages/ui`: デザイントークン（CSS 変数 → Tailwind v4 の `@theme`）、同梱フォント、ランプ・ストリップ・ボタン・フォームなどのプリミティブ（UI デザイン計画の語彙）。(3) `apps/relay-desktop`: Vite アプリ。画面は `features/*` に 1 画面 1 ディレクトリ。状態はサーバー（Admin API + `/events`）が正で、TanStack Query のキャッシュを WebSocket のイベントで無効化する。UI にビジネスロジックを置かない（spec §6.1）。接続情報（URL + トークン）の取得は `ConnectionSource` で抽象化し、Tauri では Rust が `relay.json` を読んで渡し、Web モード（開発・E2E）では利用者が URL とトークンを入力する（メモリのみ。永続化しない）。`src-tauri/` は薄い殻（プロセス管理・トレイ・`relay.json` 読み取りのみ）で、純ロジックは tauri 非依存の `relay-link` クレートに分け、こちらは本環境でも `cargo test` できる。

**Tech Stack（2026-12-20 に `npm view` / crates.io インデックスで存在確認済み。すべて完全固定、`^` を使わない）:**

- 実行時: `react@19.3.1` `react-dom@19.3.1` `react-router-dom@7.18.8` `@tanstack/react-query@5.108.9` `i18next@27.2.15` `react-i18next@18.0.4` `@dnd-kit/core@6.3.1` `@dnd-kit/sortable@10.0.0` `@dnd-kit/utilities@3.2.2` `@codemirror/state@6.7.6` `@codemirror/view@6.44.3` `@codemirror/lang-json@6.0.2` `@codemirror/language@<pnpm view で取得し固定>` `@codemirror/legacy-modes@6.5.5`（TOML 構文）`smol-toml@1.9.1`（TOML の構文確認用。保存は生バイト列）`@fontsource-variable/schibsted-grotesk@5.3.1` `@fontsource-variable/martian-mono@5.3.1`（どちらも **OFL-1.1**）`@tauri-apps/api@2.13.0`
- ビルド・テスト: `vite@8.4.4` `@vitejs/plugin-react@6.3.1` `tailwindcss@4.3.5` `@tailwindcss/vite@4.3.5` `vitest@5.1.2` `jsdom@31.3.0` `@testing-library/react@16.3.3` `@testing-library/user-event@14.6.15` `@testing-library/jest-dom@8.0.0` `@testing-library/dom`（react の peer。`pnpm view` で最新 10.x を固定）`@playwright/test@1.63.0`（**Chromium リビジョン 1243 = `/opt/pw-browsers/chromium-1243`**。1.63.0 の `browsers.json` で確認済み。これより新しいとブラウザが見つからない）`@axe-core/playwright@4.14.1` `axe-core@4.14.1` `openapi-typescript@7.13.0` `typescript@5.9.3`（【計画時の判断】`openapi-typescript` の peer が `typescript ^5` のため、npm の最新 7.x ではなく 5.9.3 に固定）`eslint@10.17.0` `typescript-eslint@8.76.0` `prettier@3.10.3` `@tauri-apps/cli@2.13.1`。`msw` は入れない（API のモックは `fetch` 注入で足りる。依存を増やさない）。Node は `.nvmrc` = 22（`vite@8` が `^20.19 || >=22.12`、`vitest@5` が `^22.12`）、パッケージマネージャーは `pnpm@10.28.0`（`packageManager` で固定）。
- Rust（`src-tauri/`。**ビルド不可、`relay-link` のみ `cargo test` 可**）: `tauri =2.13.1`、`tauri-build =2.8.1`、`tauri-plugin-shell =2.6.0`（Rust 側からの sidecar 起動だけに使う）、`serde`・`serde_json`（`relay-link` 用、`cargo add` で取得できる最新 1.x を `=` で固定）、`ureq =2.12.1`（ヘルスチェック用、`default-features = false`）。`Cargo.lock` は `relay-link` を含むワークスペースでこの環境で生成してコミットする。tauri 本体の依存解決は CI の初回で確定するので、CI が `Cargo.lock` を更新したら取り込む（Task 14）。
- 追加インストール不可のもの: 他のホストへの通信（フォント CDN・アイコン CDN など）。**リモートフォント・リモートアイコンは使わない**。アイコンは `packages/ui` に自作の SVG（ラック用 8 個 + ランプ + コード端子）として置く（`lucide-react` も入れない。UI デザイン計画の「ラックのアイコン」に合わせた線の太さと形を揃えるため）。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md`（§3 リポジトリ構成と型の自動生成、§4.1 ディレクトリ、§4.2 ディスカバリ `relay.json`、§4.4 CORS / Host、§5.10 Admin API、§6.1 プロセス構成、§6.2 画面構成、§9 セキュリティ、§11 Desktop の Playwright、§13 Phase 2、§14 配布）、`docs/superpowers/specs/2026-12-19-relay-desktop-ui-design.md`（**拘束力あり**）、契約: `spec/admin-api.openapi.yaml` と `docs/admin-api.md`、`spec/config.schema.json`。

**前段:** `docs/superpowers/plans/2026-12-19-relay-phase-2a-admin-api.md`（完了）と同 followups（OpenAPI の TS 型生成と CI 検査は本計画へ持ち越し済み）。

**見積（目安）:** 実装 16 タスク ≒ **44 時間**（Task 4・5・9・10・13・14・15・16 が重く各 3 時間前後、Task 1・12 が軽く 2 時間前後）。サブエージェント駆動のレビュー波（タスクごとの spec / test / security レビューと最後の全体レビュー + 修正ウェーブ）と、スクリーンショット批評の手直しを含めると 60〜70 時間程度。Phase 2b（AI アシスタント UI、シミュレーターの動き、利用量グラフ、自動起動、自動アップデート）は本計画の完了後。

## Global Constraints

- **レイアウト**: `packages/api-client`、`packages/ui`、`apps/relay-desktop`（Vite アプリ + `src-tauri/`）、ルートに `pnpm-workspace.yaml`・`package.json`・`.nvmrc`・`.npmrc`（`engine-strict=true`、`ignore-scripts=true`。postinstall が要るのは `@tauri-apps/cli` と `esbuild` 系だけで、必要なものは `onlyBuiltDependencies` に明示）。`cli/` と `apps/desktop/` は本計画で作らない。Go のコードは変更しない（Admin API の不足は「発見事項」として followups に書き、UI 側で回避せず、必要なら別途 Go の修正計画にする）。
- **SPDX**: 新規のソースファイル（`.ts` `.tsx` `.css` `.rs` `.mjs`）の先頭に `// SPDX-License-Identifier: Apache-2.0`（CSS は `/* … */`）。ライセンスは Apache-2.0。
- **依存の衛生**: すべて完全固定。新しい依存は Tech Stack の表にあるものだけ。足したくなったら止まって報告する。`pnpm view <pkg> version` が失敗した場合も止まって報告（推測で別パッケージに替えない）。ネットワークは npm レジストリ・GitHub・crates.io のみ到達可能。
- **秘密情報の衛生（最重要）**:
  - トークン（`relay.json` の `token`）を **URL（クエリ・パス・ハッシュ）に入れない**、`localStorage` / `sessionStorage` / IndexedDB / Cookie / Tauri の `store` に保存しない、`console.*` に出さない、エラーメッセージ・Query キー・React のエラー境界の表示に含めない。トークンを持つオブジェクトは `toString()` / `toJSON()` / `util.inspect` で `[redacted]` になる。WebSocket は `Sec-WebSocket-Protocol: frapto.v1, frapto.token.<token>` だけ（`docs/admin-api.md` §8）。
  - キーの値（`POST /keys` の `value`）は、入力欄 → リクエスト本文の間だけ存在し、**送信が成功しても失敗しても**、入力欄の値・コンポーネントの state・ref・TanStack Query のミューテーションキャッシュ・エラー表示・DOM のどこにも残さない（`useMutation` の `variables` に載せない。素の `async` 関数 + ローカル state で送る）。入力欄は `type="password"` `autocomplete="off"` `spellcheck="false"`。レスポンスの `masked` は表示するが、将来の AI アシスタント用の文脈には渡さない（型 `AssistantSafeKey` で `masked` を持たない型を用意し、Phase 2b が使えるようにする）。
  - 画面に出すエラーは `AdminApiError` の `type` と `message`（サーバーが値をエコーしないことは Admin API 側で保証済み）。クライアントが自分で組み立てるエラー文に、入力値を差し込まない。
- **CSP（厳格）**: `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'`。**インラインスクリプト・`eval`・リモートのスクリプト / フォント / 画像 / スタイルは禁止。** CSP 文字列の単一の出所は `apps/relay-desktop/csp.ts`（Vite の開発・プレビューサーバーがヘッダーで配り、`tauri.conf.json` の `app.security.csp` と**同一であることをテストで強制**する）。E2E は `securitypolicyviolation` を 1 件でも検知したら失敗する。CodeMirror 等が `<style>` 注入で違反する場合は、まず構築済みスタイルシート（`adoptedStyleSheets`）で回避し、それでもだめなら `style-src-elem` だけを緩め、理由を `docs/relay-desktop.md` に書く【計画時の判断】。
- **フォント**: Schibsted Grotesk（UI 全般、可変）と Martian Mono（数値・ID・レイテンシ・キー名のみ）を `@fontsource-variable/*` から**同梱**（Vite がアセットとして出力。`@font-face` は `'self'` の URL のみ。CDN・`fonts.googleapis.com` を参照しない）。両方 **SIL OFL-1.1**（`npm view <pkg> license` で確認済み）。リポジトリ直下に `NOTICE`（Apache-2.0 の NOTICE 慣習）を新設し、フォント 2 つの著作権表示・ライセンス名・ライセンス全文ファイル（`licenses/OFL-1.1-<font>.txt`、パッケージ同梱の `OFL.txt` / `LICENSE` をコピー）への参照を書く。`scripts/check-notice.mjs` が「ビルドに含まれる `@font-face` の family が NOTICE に載っている」ことを検査し、CI に入れる。日本語は OS のゴシック（`"Hiragino Sans", "Yu Gothic UI", "Meiryo", "Noto Sans CJK JP", "Noto Sans JP", sans-serif`）にフォールバック。
- **状態は色だけで表さない**: ランプ・ストリップの目盛・差分・フォーム検証のすべてで、形（● ◐ ○ ×）とラベル（「正常」「休止中」「失敗」「無効」）を必ず伴う。`axe` の `color-contrast`（本文 4.5:1）を light / dark の両方で通す。
- **アクセシビリティの床**: キーボードだけで全操作ができる（パッチ盤の並べ替えを含む）、フォーカスが常に見える（Brass の 2px アウトライン + オフセット）、`prefers-reduced-motion` で点灯演出・コードの張り替えアニメーションを省く、900〜1600px で崩れない・横スクロールが出ない。ライブ更新は `aria-live="polite"` の領域に要約だけを出す（目盛 1 つごとに読み上げない）。
- **i18n**: 日本語・英語の両方を最初から用意する。既定は OS の言語（`navigator.language` が `ja` で始まれば `ja`、他は `en`）。利用者の選択だけを `localStorage['frapto.ui']`（`{lang, theme}` のみ）に保存。キーは `features/<screen>.<key>` の名前空間で、`ja.json` と `en.json` の**キー集合が完全一致**することをテストで強制する。文言は UI デザイン計画 §4 に従う（ボタンは何が起こるかを書く、エラーは謝らず直し方を書く、空の画面は次の操作へ誘導、全画面で同じ操作は同じ名前）。数値・日時は `Intl` で整形。ハードコードされた日本語・英語の文字列（`t()` を通らないリテラル）を ESLint ルールで禁止する（`no-restricted-syntax`、テストファイルは除外）。
- **契約の自動生成**: `packages/api-client/src/generated/schema.d.ts` は `spec/admin-api.openapi.yaml` から `openapi-typescript` で生成してコミットし、CI で「再生成して `git diff --exit-code`」。手で編集しない。生成物と実装の食い違いは型エラー（`tsc`）で検出する。
- **TDD**: ロジック（クライアント・ストア・変換・並べ替え・検証）は Vitest + Testing Library で先に失敗するテストを書く。見た目は Playwright のスクリーンショット批評と axe で確認する（ピクセル比較のゴールデンは使わない: フォント・OS 差で壊れやすい。代わりに「重なり・はみ出し・コントラスト・フォーカス到達」を DOM 計測のアサーションで検査する）。ユニットテストの `fetch` は注入、WebSocket は `FakeWebSocket`。E2E は**実バイナリ**。
- **E2E の実体**: Playwright は `@playwright/test@1.63.0` を `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers` で動かす（Chromium のみ。`channel` 指定なし、`headless`）。Relay は `relay/` から `go build -o <tmp>/frapto-relay ./cmd/frapto-relay` でビルドし、ワーカーごとに新しい `FRAPTO_HOME`（一時ディレクトリ）と `FRAPTO_SECRETS_BACKEND=file` で起動する（`relay/test/e2e/e2e_test.go` の `startRelay` と同じ手順）。設定は `fake` プロバイダー（`script = ["429"]` / `["ok"]` / `["500"]` など）。UI の Origin（`http://127.0.0.1:4173`）は `[server] allowed_origins` で許可する（Phase 2a-1 の仕組み）。
- **Tauri は未検証**: `src-tauri/` はこの環境（WebKit / GTK 無し）でビルドも実行もできない。コードとコメントと `docs/relay-desktop.md` に「UNVERIFIED: not built or run in the authoring environment」を明記し、CI（Linux / macOS / Windows の `tauri build --no-bundle` または `cargo check`）で検証し、結果を followups と手動受け入れチェックリストに書く。検証できたと書いてはならない。
- **スコープ外（Phase 2b 以降）**: AI アシスタント UI（右パネルは**レイアウトの枠と開閉だけ**、中身は空のスロットコンポーネント `AssistantSlot` と型 `AssistantSafeKey`）、シミュレーターのコードが順に光る動き（枠として `SimulateSlot` と、ルート画面の「シミュレート」ボタン位置のみ。ボタンは Phase 2b まで出さない）、利用量グラフ（ラックの「利用量」項目は枠のみ・無効表示）、自動起動、自動アップデート、モデル画面（同、ラックに枠のみ）。コード署名、`apps/desktop`、`cli/`。

## Review Focus

1. **キー値の漏えい**: `POST /keys` の値が、成功・失敗（422 / 409 / 504 / ネットワーク切断）のどの経路でも、DOM・state・Query キャッシュ・エラー表示・`console`・スクリーンショットに残らない。送信中に別画面へ移動して戻っても残らない（Task 7 `clears the value after success/failure`、`never stores the value in the mutation cache`、E2E `TestNoSecretInPageAfterKeyFlow`）。
2. **古い画面からの上書き（412）**: ルートのパッチ盤・設定エディタ・プロバイダー編集が、他者（手編集・別ウィンドウ）の変更後に保存して 412 を受けたとき、**黙って上書きも黙って破棄もしない**。「サーバーの最新」と「自分の変更」を並べて、再適用か破棄を選ばせる。428（If-Match なし）はクライアントのバグなので、型で付け忘れを不可能にする（Task 10、11 の `PreconditionConflict` フロー）。
3. **接続断・再接続・トークンのローテーション**: Relay が落ちる / `token rotate` / スリープ復帰で、画面が空白・無限スピナー・古い値の「正常」表示にならない。切断中は最後の値を「古い」と明示して薄くし、変更系ボタンを無効にし、再接続したら REST で状態を取り直す（イベントは再送されない）。トークン回転（close 1008）では `relay.json` を再読込して新しいトークンで再接続する（Task 3、5、15）。
4. **空・初回・巨大データ**: プロバイダー 0 件、ルート 0 件、ログ 0 件、キー 0 件、`warnings` だけが返る、ターゲット 30 件のルート、ログ数千件、非常に長いモデル名 / キー名 / 日本語を、崩さず（はみ出し・重なり・横スクロール無し）表示する。リクエストの帯は件数に上限を持つ（Task 6、9、13、15）。
5. **キーボードと支援技術**: パッチ盤の並べ替え（dnd-kit の KeyboardSensor）、フォーカストラップのあるダイアログ、ライブ更新の読み上げ量、ランプのラベル、`prefers-reduced-motion`、ダーク / ライトのコントラスト（Task 4、9、10、16）。

---

## 共通 UI 手順（UI を書くタスクはすべてこれを実行する。各タスクの「スクリーンショット批評」はこの手順の具体化）

1. **スキルの起動**: 最初に `frontend-design:frontend-design` を起動する。UI デザイン計画の §2〜§5 を読み直す。同じ型（同寸のカード、大きな数字、グラデーション、全部大文字のラベル、影）に寄っていないかを、実装の前（スケッチの段階）と後（スクリーンショット）で 2 回確認する。
2. **撮影**: `apps/relay-desktop/e2e/support/shoot.ts` の `shoot(page, name, {themes, langs, widths})`（Task 15 で作るが、Task 4〜13 は `e2e/support/gallery.ts` の簡易版を使う）。最低: `light/en/1280`、`dark/ja/1280`、`light/ja/900`。Task 16 で全画面 × `light|dark` × `ja|en` × `900|1280|1600` を撮る。出力先 `apps/relay-desktop/e2e/__shots__/`（`.gitignore`）。Chromium は `/opt/pw-browsers/chromium-1243`。日本語フォントが無い環境で字形が豆腐になる場合は `fc-list :lang=ja` を確認し、豆腐は不具合として扱わず撮影メモに書く（`wqy-zenhei` があるので通常は表示される）。
3. **批評**: 撮った画像を `Read` ツールで**実際に見て**、次をタスクごとの基準に沿って確認し、結果をタスクのコミットメッセージ本文に「批評: 見つけたこと / 直したこと / 残したこと」として 3 行以上書く。
   - 重なり・はみ出し・切れ（長い日本語、長い ID）、行長 72 文字以内、余白のリズム
   - 階層が太さと大きさだけで作られているか。ランプが形とラベルを伴っているか
   - Brass が「選択・フォーカス・コード」以外に使われていないか。影・同寸カード・大きな数字が無いか
   - ダークで Brass と Lamp の色が地に埋もれていないか
4. **機械検査**: `axe`（`@axe-core/playwright`、`wcag2a` `wcag2aa` `wcag21aa` タグ、light / dark）の違反ゼロ。DOM 計測アサーション（`scrollWidth <= clientWidth`、要素の矩形が重ならない）。
5. **修正ループ**: 批評で見つけた問題は直して再撮影し、最後の画像で再確認してから commit する（「直したはず」で終わらない）。

---

## File Structure

```
package.json pnpm-workspace.yaml .npmrc .nvmrc tsconfig.base.json eslint.config.js .prettierrc
NOTICE licenses/OFL-1.1-schibsted-grotesk.txt licenses/OFL-1.1-martian-mono.txt   # 新規
scripts/check-notice.mjs scripts/gen-api-types.mjs                                  # 新規
.github/workflows/desktop.yml                                                       # 新規
packages/api-client/
  src/generated/schema.d.ts            # openapi-typescript の生成物（コミット）
  src/{connection,errors,http,client,events,index}.ts
  src/*.test.ts
packages/ui/
  src/tokens.css  src/fonts.css  src/theme.ts
  src/icons/*.tsx
  src/components/{Lamp,Strip,Rack,Button,Field,Dialog,Banner,Tick,EmptyState,Cord}.tsx
  src/gallery/                         # スクリーンショット用の見本ページ
apps/relay-desktop/
  index.html vite.config.ts csp.ts tsconfig.json playwright.config.ts
  src/{main,App}.tsx
  src/app/{shell,router,connection,queries,events}/…
  src/i18n/{index.ts,ja.json,en.json}
  src/features/{dashboard,keys,providers,routes,config,logs,test,onboarding}/…
  e2e/{support,tests}/…
  src-tauri/{Cargo.toml,tauri.conf.json,build.rs,capabilities/default.json,src/main.rs,src/lib.rs,relay-link/}
docs/relay-desktop.md                                                               # 新規
```

---

### Task 1: モノレポの土台（pnpm ワークスペース・ツールチェーン・CI・NOTICE の骨格）

**Files:**

- Create: `package.json`, `pnpm-workspace.yaml`, `.npmrc`, `.nvmrc`, `tsconfig.base.json`, `eslint.config.js`, `.prettierrc`, `.github/workflows/desktop.yml`, `NOTICE`, `scripts/check-notice.mjs`, 各パッケージの `package.json` / `tsconfig.json` の最小の骨格（`packages/api-client`、`packages/ui`、`apps/relay-desktop`）
- Modify: `.gitignore`（`node_modules/`、`apps/relay-desktop/dist/`、`apps/relay-desktop/e2e/__shots__/`、`apps/relay-desktop/test-results/`、`apps/relay-desktop/src-tauri/target/`）, `CLAUDE.md`（JS のコマンドと「Current plan」を本計画へ）
- Test: `scripts/check-notice.test.mjs`（`node --test`）

**Interfaces:**

- Produces（以降のタスクが使うルートのスクリプト）: `pnpm -r typecheck`（`tsc --noEmit`）、`pnpm -r test`（Vitest）、`pnpm lint`（ESLint + Prettier check）、`pnpm gen:api`（`scripts/gen-api-types.mjs` を実行して `schema.d.ts` を再生成）、`pnpm --filter relay-desktop build` / `e2e` / `dev`、`pnpm check:notice`。パッケージ名: `@frapto/api-client`、`@frapto/ui`、`relay-desktop`（private）。
- `scripts/check-notice.mjs`: `node scripts/check-notice.mjs <dist-css-glob>` が出力 CSS の `@font-face` の `font-family` 一覧を取り出し、`NOTICE` に各 family 名が含まれなければ終了コード 1。

- [ ] **Step 1: 失敗するテストを書く** — `check-notice.test.mjs`: `fails when a bundled font family is missing from NOTICE`（一時 CSS に `Foo Sans`、NOTICE に無い → exit 1）、`passes when every family is listed`、`ignores system font stacks in font-family declarations outside @font-face`
- [ ] **Step 2: 失敗を確認する** — `node --test scripts/` → FAIL
- [ ] **Step 3: 実装する** — (a) 上記の骨格。`pnpm install --frozen-lockfile` が通る `pnpm-lock.yaml` を生成してコミット（Tech Stack の固定バージョンのみ。`pnpm view` で存在確認した結果を `package.json` に反映。`@codemirror/language` と `@testing-library/dom` の固定バージョンはここで決める）。(b) `desktop.yml` のジョブ: `web`（Node 22、`pnpm install --frozen-lockfile`、`pnpm lint`、`pnpm -r typecheck`、`pnpm -r test`、`pnpm gen:api && git diff --exit-code`、`pnpm --filter relay-desktop build`、`pnpm check:notice`）、`e2e`（Go をセットアップ、`pnpm exec playwright install chromium`、`pnpm --filter relay-desktop e2e`）、`tauri`（OS マトリクス ubuntu / macos / windows、Linux は `libwebkit2gtk-4.1-dev` 等を `apt-get` で入れる、`cargo test -p relay-link` と `pnpm --filter relay-desktop exec tauri build --no-bundle`。**まだ Task 14 の殻が無いので `if: hashFiles('apps/relay-desktop/src-tauri/Cargo.toml') != ''`**）。`relay.yml` は変更しない。(c) `NOTICE` はフォント 2 つの節の見出しだけ置く（本文は Task 4）。
- [ ] **Step 4: 成功を確認する** — `pnpm install --frozen-lockfile && pnpm lint && pnpm -r typecheck && node --test scripts/`
- [ ] **Step 5: コミット** — `web: pnpm monorepo skeleton, pinned toolchain, desktop CI workflow and NOTICE check`

---

### Task 2: `@frapto/api-client`（生成型 + 型付き fetch）

**Files:**

- Create: `scripts/gen-api-types.mjs`, `packages/api-client/src/{generated/schema.d.ts,connection.ts,errors.ts,http.ts,client.ts,index.ts}`
- Test: `packages/api-client/src/{http,client,connection}.test.ts`

**Interfaces:**

- Consumes: `spec/admin-api.openapi.yaml`（`paths` / `components` を生成。`operationId` 一覧は生成物で確認）、`openapi-typescript@7.13.0`
- Produces:

  ```ts
  // connection.ts
  export interface ConnectionInfo { baseUrl: string; token: Secret; mode?: string; owned?: boolean }
  export class Secret { constructor(value: string); reveal(): string; toString(): '[redacted]'; toJSON(): '[redacted]' }  // util.inspect.custom も [redacted]
  export interface ConnectionSource { kind: 'tauri' | 'manual'; get(): Promise<ConnectionInfo>; refresh(): Promise<ConnectionInfo> }

  // errors.ts
  export type Problem = { path?: string; message: string }
  export class AdminApiError extends Error {
    status: number; type: string; problems: Problem[]; references?: Record<string, string[]>
    etag?: string               // 412 / 428 のときのサーバーの現在値があれば
    get isPreconditionFailed(): boolean   // 412
  }
  export class NetworkError extends Error { cause?: unknown }   // fetch 自体の失敗・タイムアウト。メッセージに URL のクエリ・ヘッダーを含めない

  // client.ts
  export type Schemas = components['schemas']
  export interface AdminClient {
    health(): Promise<Schemas['HealthShallow']>
    healthDeep(): Promise<Schemas['HealthDeep']>
    getConfig(opts?: { view?: 'assistant' }): Promise<{ config: Schemas['Config']; etag: string; valid: boolean; problems: Problem[]; warnings: Problem[] }>
    getConfigToml(): Promise<{ text: string; etag: string }>
    putConfig(etag: string, config: Schemas['Config']): Promise<{ etag: string; changed: boolean }>
    putConfigToml(etag: string, text: string): Promise<{ etag: string; changed: boolean }>
    validateConfig(p: Schemas['Proposal']): Promise<Schemas['ValidateResponse']>
    diffConfig(p: Schemas['Proposal']): Promise<Schemas['DiffResponse']>
    listProviders(): …; getProvider(id): …; createProvider(req): …; putProvider(id, req, etag?): …; deleteProvider(id): …; testProvider(id): Promise<Schemas['ProbeResult']>
    listKeys(): Promise<Schemas['KeyList']>
    createKey(input: { name: string; value: string; replace?: boolean }): Promise<Schemas['Key']>   // value は本文にだけ入り、戻り値・エラーに含まれない
    deleteKey(id): …; testKey(id): …; enableKey(id): …; disableKey(id): …
    listRoutes(): …; getRoute(name): …; createRoute(req): …; putRoute(name, req, etag: string): …; deleteRoute(name): …; simulateRoute(name): Promise<Schemas['SimulateResponse']>
    listLogs(q?: { route?: string; since?: string; errors?: boolean; limit?: number }): Promise<Schemas['LogList']>
    getLog(id: string): Promise<Schemas['RequestLog']>
    chat(req: { model: string; messages: {role: string; content: string}[] }): Promise<{ body: unknown; requestId: string; target?: string; fallbackReason?: string; status: number }>   // /v1/chat/completions。X-Frapto-* ヘッダーを読む
  }
  export function createAdminClient(src: ConnectionSource, opts?: { fetch?: typeof fetch; timeoutMs?: number }): AdminClient   // 既定 timeoutMs 15000
  ```

  `putConfig` / `putConfigToml` / `putRoute` は `etag` が**必須の引数**（型で If-Match の付け忘れを不可能にする）。`ETag` は応答ヘッダーから読む。401 を受けたら `src.refresh()` を 1 回だけ試し、同じ要求を 1 回だけ再送する。
  `scripts/gen-api-types.mjs`: `openapi-typescript spec/admin-api.openapi.yaml -o packages/api-client/src/generated/schema.d.ts`（先頭に `// Generated. Do not edit.` と SPDX）。

- [ ] **Step 1: 失敗するテストを書く**（`fetch` 注入、`ConnectionSource` のスタブ）
  - http: `it('sends the token only in the Authorization header')`（URL・クエリ・本文に token 文字列が無い）、`it('never puts the token in thrown errors')`（`JSON.stringify(err)`・`err.message`・`err.stack` に無い）、`it('retries once after refresh on 401')`、`it('does not retry twice')`、`it('maps problem+json style errors to AdminApiError with problems')`、`it('wraps fetch failure as NetworkError without URL query')`、`it('times out')`
  - client: `it('putConfig sends If-Match and returns the new ETag')`、`it('412 surfaces isPreconditionFailed')`、`it('putConfigToml sends application/toml bytes unchanged')`（コメント付きの文字列がそのまま本文）、`it('createKey keeps the value out of the result and the error')`（成功・422・409・ネットワーク失敗の 4 経路で `value` の文字列を全走査）、`it('encodes ":test" style operations')`（`/providers/{id}:test`、id は `encodeURIComponent`）、`it('chat reads X-Frapto headers')`
  - connection: `it('Secret is redacted in toString, JSON and inspect')`
  - 型テスト（`expectTypeOf`）: `putConfig` は etag なしでコンパイルできない（`// @ts-expect-error`）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter @frapto/api-client test` → FAIL
- [ ] **Step 3: 実装する** — 生成 → `http.ts`（`request<T>(method, path, {query, body, headers})`、JSON 以外の Accept / Content-Type を扱う）→ `client.ts`。戻り値の型は必ず生成型から取る（手書きの重複型を作らない）。
- [ ] **Step 4: 成功を確認する** — `pnpm gen:api && git diff --exit-code && pnpm --filter @frapto/api-client test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `web: api-client with generated OpenAPI types and a typed fetch`

---

### Task 3: `@frapto/api-client` の WebSocket イベントクライアント（再接続・再同期）

**Files:**

- Create: `packages/api-client/src/events.ts`, `packages/api-client/src/testing/fake-websocket.ts`（テスト用。公開しない）
- Modify: `packages/api-client/src/index.ts`
- Test: `packages/api-client/src/events.test.ts`

**Interfaces:**

- Consumes: Task 2 の `ConnectionSource` / `AdminClient.health()`、`docs/admin-api.md` §8（フレーム形式 `{seq,type,ts,data}`、初回 `hello`、再送なし、close 1013 / 1008 / 1001、`?types=`、クライアントはデータフレームを送らない）
- Produces:

  ```ts
  export type EventType = 'request.completed' | 'key.state_changed' | 'breaker.changed' | 'config.reloaded' | 'job.updated'
  export type RelayEvent = { seq: number; ts: string } & (  // Schemas['EventRequestCompleted'] 等からの判別共用体
    | { type: 'request.completed'; data: Schemas['RequestLog'] } | { type: 'key.state_changed'; data: … } | … )
  export type StreamStatus =
    | { state: 'connecting' } | { state: 'open' } | { state: 'reconnecting'; attempt: number; nextInMs: number }
    | { state: 'relay_down' }         // REST のプローブが NetworkError
    | { state: 'auth_failed' }        // REST が 401/403（refresh 後も）
  export interface EventStream { close(): void; readonly status: StreamStatus }
  export function openEventStream(src: ConnectionSource, handlers: {
    onEvent(e: RelayEvent): void
    onStatus(s: StreamStatus): void
    onResync(reason: 'reconnect' | 'slow_consumer' | 'token_rotated'): void   // 再接続できたら必ず呼ぶ（REST で取り直す合図）
  }, opts?: { types?: EventType[]; WebSocketImpl?: typeof WebSocket; backoff?: { baseMs: 250; maxMs: 10_000; jitter: 0.2 }; random?: () => number; setTimeout?: … }): EventStream
  ```
  - 振る舞い: サブプロトコル `["frapto.v1", "frapto.token." + token]`、URL は `ws://host/admin/v1/events[?types=…]`（**トークンは URL に入れない**）。選択されたサブプロトコルが `frapto.v1` でなければ（トークンをエコーしていたら）接続を閉じてエラー。`hello` で `open`。切断（1006 / 1013 / 1001）→ 指数バックオフ（250ms × 2^n、上限 10s、ジッタ ±20%）で再接続し、成功したら `onResync`。1013 は `onResync('slow_consumer')`。1008（`token rotated`）は `src.refresh()` してから**待たずに**再接続、`onResync('token_rotated')`。ブラウザは WebSocket のハンドシェイク失敗の理由が見えないので、失敗が続いたら `client.health()`（トークン不要）→ 失敗なら `relay_down`、`healthDeep()` が 401 なら refresh を 1 回試して駄目なら `auth_failed`（再試行を止める。`retry()` で再開）。データフレームを送らない。`close()` は再接続を止めタイマーを解放。

- [ ] **Step 1: 失敗するテストを書く**（`FakeWebSocket` と偽タイマー）
  - `it('offers frapto.v1 and the token as subprotocols and keeps the token out of the URL')`、`it('rejects a server that echoes the token subprotocol')`、`it('delivers typed events and ignores unknown types')`、`it('applies the types filter in the query')`、`it('reconnects with exponential backoff and jitter, capped at 10s')`、`it('calls onResync after every successful reconnect, not after the first connect')`、`it('1013 reconnects and reports slow_consumer')`、`it('1008 refreshes the connection before reconnecting')`、`it('reports relay_down when the REST probe fails and recovers when it succeeds')`、`it('reports auth_failed and stops retrying after a failed refresh')`、`it('never sends a frame')`、`it('close() cancels timers and does not reconnect')`、`it('ignores malformed frames without throwing')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter @frapto/api-client test events` → FAIL
- [ ] **Step 3: 実装する** — 状態機械を純関数（`nextBackoff(attempt, random)`）と薄い I/O に分ける。
- [ ] **Step 4: 成功を確認する** — `pnpm --filter @frapto/api-client test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: コミット** — `web: websocket event stream with reconnect, resync and token-rotation handling`

---

### Task 4: `@frapto/ui` デザイン言語（トークン・同梱フォント・NOTICE・プリミティブ）

**UI タスク**: 共通 UI 手順を実行する（`frontend-design:frontend-design` を起動）。

**Files:**

- Create: `packages/ui/src/{tokens.css,fonts.css,theme.ts,index.ts}`, `packages/ui/src/icons/*.tsx`（ラック 8 個: dashboard / providers / routes / models / test / logs / usage / settings、コード端子、ランプ用の形）, `packages/ui/src/components/{Lamp,Strip,Tick,Button,Field,Dialog,Banner,EmptyState,Cord}.tsx`, `packages/ui/src/gallery/Gallery.tsx`, `licenses/OFL-1.1-*.txt`
- Modify: `NOTICE`（フォント 2 つ: 名前・著作権表示・OFL-1.1・同梱ファイルの場所）
- Test: `packages/ui/src/**/*.test.tsx`, `apps/relay-desktop/e2e/tests/ui-gallery.spec.ts`（Task 15 のハーネスができるまでは `packages/ui` の簡易 Playwright 設定で撮る）

**Interfaces:**

- Consumes: UI デザイン計画 §2（色・書体・形）。値: Enamel `#E8ECEA`、Panel `#F5F7F5`、Bakelite `#1D2326`、Brass `#B58A3C`、Lamp green `#2F9A6E`、Lamp red `#C0452F`、Cord blue `#3C5BA9`。ダークは「同じ名前、別の値」（Bakelite を地、Enamel を文字。Brass / Lamp のダーク値は**実装者がコントラスト計算で決め、`tokens.css` に根拠をコメントする**: 本文 4.5:1、UI 部品 3:1）。スケール 12 / 14 / 16 / 20 / 28、本文 14px・行間 1.6、角丸 3px、影なし。
- Produces:

  ```ts
  export type LampState = 'ok' | 'cooling' | 'invalid' | 'disabled' | 'down' | 'degraded' | 'unknown'
  // <Lamp state label? size?> — 形（● ◐ × ○ …）+ ラベル（既定は i18n 済みの文字列を props で受ける。ui は i18n を持たない）。label は必須 prop。
  export function Lamp(p: { state: LampState; label: string; compact?: boolean }): JSX.Element
  // Strip: 横長の行（role="row" 風の構造は使う側が決める）。選択状態は Brass の縦線。
  export function Strip(p: { selected?: boolean; as?: 'div'|'li'|'tr'|'button'; children: ReactNode; … }): JSX.Element
  // Tick: 直近リクエストの 1 目盛。kind: 'ok' | 'fallback' | 'failed'。形: 実線の縦棒 / 先が分岐 / 先に ×。aria-label 必須
  export function Tick(p: { kind: 'ok'|'fallback'|'failed'; label: string }): JSX.Element
  export function Button(p: { variant: 'primary'|'secondary'|'danger'|'quiet'; busy?: boolean; … }): JSX.Element  // busy 中は二重送信不可 + aria-busy
  export function Field(p: { label: string; hint?: string; error?: string; children(id): ReactNode }): JSX.Element
  export function Dialog(p: { open: boolean; title: string; onClose(): void; children: ReactNode }): JSX.Element   // フォーカストラップ、Esc、背景のスクロール固定、閉じたらトリガーへフォーカスを戻す
  export function Banner(p: { tone: 'info'|'warn'|'error'; title: string; actions?: ReactNode; children?: ReactNode }): JSX.Element   // role="status" / "alert"
  export function EmptyState(p: { title: string; body: string; action?: ReactNode }): JSX.Element
  export function Cord(p: { from: Point; to: Point; state: 'idle'|'active'|'resting'; label?: string }): JSX.Element   // SVG の三次ベジェ。resting は Cord blue で薄く + 破線。経路データだけ（アニメーションの枠は Task 9）
  export function cordPath(from: Point, to: Point): string   // 純関数。from.x < to.x、水平接線のベジェ
  export function setTheme(t: 'light'|'dark'|'system'): void; // <html data-theme> を切り替える
  ```

  フォントは `fonts.css` が `@fontsource-variable/schibsted-grotesk` と `@fontsource-variable/martian-mono` の `wght.css` を `@import` し、`--font-ui` / `--font-mono` を定義。Tailwind v4 は `@theme inline` にトークン（色・フォント・スケール）を写す。`Mono` ユーティリティ（`font-mono` + `tabular-nums`）は数値と識別子専用。

- [ ] **Step 1: 失敗するテストを書く**
  - `Lamp.test.tsx`: `it('renders a shape and a label for every state')`（`it.each` で全 `LampState`。形の文字 / SVG の `data-shape` とラベルがある）、`it('never conveys state by color alone: label text is always in the accessible name')`、`it('requires a label (type error without)')`
  - `Cord.test.ts`: `it('cordPath starts at from and ends at to with horizontal tangents')`、`it('is stable for equal x (no NaN)')`、`it('resting cords are dashed')`
  - `Dialog.test.tsx`: `it('traps focus and restores it to the trigger on close')`、`it('closes on Escape')`、`it('is labelled by its title')`
  - `Button.test.tsx`: `it('ignores clicks while busy')`
  - `tokens.test.ts`: `it('defines every token in both light and dark')`、`it('text and background pairs meet 4.5:1 in both themes')`（トークンの hex から相対輝度を計算する純関数のテスト。ペアの表をテストに持つ）
  - `fonts.test.ts`: `it('references no remote URL in any CSS')`（`packages/ui/src` と `apps/relay-desktop/src` の CSS に `http://` `https://` が無い）
  - Playwright（簡易）: `gallery.spec.ts` — 見本ページ（`/gallery`）の light / dark で `axe` 違反ゼロ、`Tab` で全インタラクティブ要素にフォーカスが見える
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter @frapto/ui test` → FAIL
- [ ] **Step 3: 実装する** — トークン → フォント同梱（`NOTICE` と `licenses/` を埋める。`pnpm check:notice` を通す）→ プリミティブ → `Gallery`（全プリミティブの全状態を、ラック・ストリップ・コードを含む「パッチ盤の断片」のレイアウトで見せる）。
- [ ] **Step 4: 成功を確認する** — `pnpm --filter @frapto/ui test && pnpm --filter relay-desktop build && pnpm check:notice && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**（共通 UI 手順）。**この画面の基準**: 見本ページで、(a) ランプ 7 状態がライト・ダークともに「形 + ラベル」で区別できる（モノクロに落としても区別がつくことを CSS `filter: grayscale(1)` のスクリーンショットでも確認）、(b) Brass が選択・フォーカス・コード以外に出ていない、(c) 数字と ID にだけ Martian Mono、(d) ストリップが同寸カードの並びに見えない。批評を commit 本文に書く。
- [ ] **Step 6: コミット** — `web: ui design system — tokens, bundled OFL fonts, lamp/strip/cord primitives`

---

### Task 5: アプリの殻（i18n・ラックのナビ・ルーター・接続層・接続断の状態）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/{index.html,vite.config.ts,csp.ts,tsconfig.json}`, `src/{main.tsx,App.tsx}`, `src/i18n/{index.ts,ja.json,en.json}`, `src/app/shell/{Shell,Rack,AssistantSlot,Theme}.tsx`, `src/app/router/routes.tsx`, `src/app/connection/{ConnectionProvider,manualSource,tauriSource,useConnectionState}.ts(x)`, `src/app/queries/{queryClient,keys,useAdmin}.ts`, `src/app/events/{EventsProvider,invalidate}.ts(x)`, `src/features/connect/{ConnectScreen,RelayMissing,AuthFailed}.tsx`
- Test: `apps/relay-desktop/src/**/*.test.tsx`, `src/csp.test.ts`, `src/i18n/i18n.test.ts`

**Interfaces:**

- Consumes: Task 2〜3 の `createAdminClient` / `openEventStream` / `ConnectionSource`、Task 4 の `Rack` / `Banner` / `Lamp` など
- Produces:

  ```ts
  // 接続の状態機械（純関数 reducer + フック）
  export type ConnState =
    | { kind: 'discovering' }
    | { kind: 'relay_missing' }
    | { kind: 'auth_failed' }
    | { kind: 'online'; info: ConnectionInfo; stream: StreamStatus }
    | { kind: 'lost'; since: number; lastGood: ConnectionInfo }; // 接続断。データは保持して「古い」と表示
  export function useConnection(): {
    state: ConnState;
    client: AdminClient | null;
    retry(): void;
    connectManually(url: string, token: string): void;
  };
  export function useIsStale(): boolean; // lost / reconnecting のとき true。変更系ボタンはこれで無効化する
  // tauriSource: window.__TAURI_INTERNALS__ がある時だけ使う。invoke('relay_connection') → {base_url, token, mode, owned}。`refresh()` は invoke('relay_reconnect')（Task 14 の Rust 側コマンド）
  // manualSource: メモリのみ。URL は http(s)://127.0.0.1|localhost|[::1] のみ受け付ける（それ以外は拒否して理由を表示）
  // イベント → キャッシュ無効化（純関数の表）
  export function invalidationsFor(e: RelayEvent): QueryKey[];
  // ラック: 項目 = dashboard | providers | routes | models* | test | logs | usage* | settings（*は枠のみ・無効表示）
  // ルートパス（HashRouter）: #/ #/providers #/keys #/routes #/test #/logs #/settings
  export const csp: string; // csp.ts
  ```
  - レイアウトは UI デザイン計画 §3（左ラック 64px・展開で文字、中央、右アシスタント枠。既定は折りたたみ。900px 未満はオーバーレイ）。ラックの各項目の下端に**そのセクションの状態ランプ**（プロバイダー: `healthDeep` の最悪状態、キー: 無効 / invalid の有無、ログ: 直近の失敗率）を置く。現在地は Brass の縦線。`prefers-reduced-motion` を尊重。
  - 接続断: `lost` のとき画面上部に `Banner tone="warn"`（「Relay との接続が切れています。最後に取得した内容を表示しています。」+ 再試行ボタン）、本文は `aria-busy` ではなく「古い」ことを `data-stale` で示して薄く表示、変更系ボタンは `useIsStale()` で無効。`relay_missing` は全画面の案内（Tauri: 「Relay を起動する」ボタン → invoke、Web: 手動接続フォーム）。`auth_failed` は「トークンが無効です」+ 再読み込み / 手動入力。
  - イベントの受信中は `aria-live="polite"` の 1 領域に「新しいリクエスト N 件」のように要約だけを出す（最大 1 秒に 1 回）。
  - i18n: `i18next` + `react-i18next`、言語検出は上記 Global Constraints。キー集合の一致テスト。

- [ ] **Step 1: 失敗するテストを書く**
  - `connection.test.ts`: `it('moves discovering → online on a healthy source')`、`it('online → lost when the stream reports relay_down, keeping lastGood')`、`it('lost → online and triggers a resync (invalidate all) on recovery')`、`it('auth_failed after a failed refresh')`、`it('manual source rejects non-loopback URLs')`、`it('manual source keeps the token in memory only')`（`localStorage` / `sessionStorage` / `document.cookie` を走査）
  - `invalidate.test.ts`: `it.each` で全 `EventType` → 無効化するキー（`key.state_changed` → keys + health、`config.reloaded` → config + providers + routes + keys + health、`request.completed` → logs + health、`breaker.changed` → health、`job.updated` → なし）
  - `csp.test.ts`: `it('tauri.conf.json csp equals csp.ts')`（`src-tauri/tauri.conf.json` は Task 14 で作る。それまでは `it.todo` ではなく、ファイルが無ければ skip せず**失敗する**ようにして Task 14 に確実に引き継ぐ → **本タスクでは `tauri.conf.json` の最小ファイルを `csp` だけで作る**）、`it('has no unsafe-inline or unsafe-eval in script-src')`
  - `i18n.test.ts`: `it('ja and en have identical key sets')`、`it('detects ja from navigator.language')`、`it('persists only {lang, theme} in localStorage')`、`it('has no hard-coded user-facing string in features (lint)')`（ESLint ルールの回帰）
  - `Shell.test.tsx`: `it('renders all rack items with labels and lamps')`、`it('marks the current route with aria-current and the brass bar')`、`it('shows the stale banner and disables mutating buttons when lost')`、`it('collapses the assistant panel by default and keeps the slot empty')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test` → FAIL
- [ ] **Step 3: 実装する** — `vite.config.ts` は `csp.ts` を dev / preview のレスポンスヘッダーに付けるプラグインを持つ。
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint && pnpm --filter relay-desktop build`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) ラック（折りたたみ 64px / 展開）に 8 項目 + ランプ、現在地の Brass 縦線、(b) 接続断バナー + 薄表示、(c) 「Relay が見つかりません」の全画面、(d) アシスタント枠の折りたたみ / オーバーレイ（900px）、(e) 日本語のラック展開でラベルが切れない。`light/en/1280`、`dark/ja/1280`、`light/ja/900` を撮る。
- [ ] **Step 6: コミット** — `web: app shell with rack navigation, i18n ja/en, connection state machine and lost-connection states`

---

### Task 6: ダッシュボード（リクエストの帯・キーのランプ表）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/dashboard/{DashboardScreen,TickStrip,KeyLampTable,useRecentRequests,useHealth,lampBoot}.ts(x)`
- Modify: `src/app/router/routes.tsx`, `src/i18n/{ja,en}.json`
- Test: `src/features/dashboard/*.test.tsx`

**Interfaces:**

- Consumes: `client.listLogs({limit: 120})`、`client.healthDeep()`（`providers[].keys[]`: `id` `name` `state` `failures` `until` `last_error_class`、`routes[]`、`jobs`、`config.in_sync`）、イベント `request.completed` / `key.state_changed` / `breaker.changed` / `config.reloaded`、Task 4 の `Tick` / `Lamp` / `Strip`
- Produces:

  ```ts
  export const TICK_CAP = 120; // 帯の最大目盛数
  export function tickKind(r: Schemas['RequestLog']): 'ok' | 'fallback' | 'failed'; // status>=400 → failed; attempts.length>1 && 成功 → fallback
  export function mergeRecent(
    prev: Schemas['RequestLog'][],
    incoming: Schemas['RequestLog'],
  ): Schemas['RequestLog'][]; // id で重複排除、received_at 降順、TICK_CAP で切る
  export function worstProviderState(h: Schemas['HealthDeep']): LampState;
  ```
  - 画面: 見出し代わりの大きな数字は使わない。上段に**直近のリクエストの帯**（1 リクエスト = 1 目盛、左が古く右が新しい。目盛にフォーカスすると詳細（ルート・ターゲット・遅延・フォールバック理由）がパネルに出る。Enter で `#/logs/<id>` へ）、下段に**キーのランプ表**（プロバイダー行の下にキー行。`Lamp` + キー名（Mono）+ 失敗回数 + クールダウンの残り（`until` から相対表示、1 秒ごとに更新しない: 次の `key.state_changed` で更新され、表示は分単位）+ `last_error_class`）。ルートの breaker 状態は 1 行の要約。設定が `in_sync=false` のときは「手編集した設定が無効です。実行中の設定が使われています」を表示。
  - 起動時に一度だけ、実状態に従ってランプが順に点灯する（約 600ms、`lampBoot`）。`prefers-reduced-motion` では即時。新しい `request.completed` は目盛の追加のみ（スライドインは 150ms、reduced-motion で無し）。
  - 空状態: リクエスト 0 件 →「まだリクエストがありません。テストチャットで 1 件送ってみます」+ ボタン（`#/test`）。プロバイダー 0 件は Task 13 のオンボーディングへ。

- [ ] **Step 1: 失敗するテストを書く**
  - `tickKind` の表（200 成功 / 200 + 2 attempts / 503 / `class: 'client_canceled'`）、`mergeRecent`（重複・順序・上限 120・古いイベントの再配送）、`worstProviderState`
  - `TickStrip.test.tsx`: `it('adds a tick when a request.completed event arrives')`、`it('caps ticks at 120 and drops the oldest')`、`it('each tick has an accessible name with result and route, not only a color')`、`it('shows a fork marker for fallback ticks')`、`it('announces a summary in the live region at most once per second')`
  - `KeyLampTable.test.tsx`: `it('shows state label + shape for ok/cooling/invalid/disabled')`、`it('updates a row on key.state_changed without refetching all')`（Query キャッシュの部分更新、または invalidate で `healthDeep` を 1 回だけ再取得）、`it('shows cooldown remaining as minutes and not a ticking timer')`、`it('shows the stale style while the connection is lost')`
  - `lampBoot.test.ts`: `it('lights lamps in order within 600ms')`、`it('skips the animation under prefers-reduced-motion')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test dashboard` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**（ハーネス前なので `FakeAdmin`（`fetch` 注入のスタブ）を `gallery` に差す）。**この画面の基準**: (a) 目盛 0 / 3 / 120 件、フォールバックと失敗が形で区別できる、(b) キー 12 本（クールダウン・invalid・無効が混在）で行が崩れない、(c) 大きな数字・同寸カード・グラデーションが無い、(d) キー名とモデル名が長い日本語・英数で切れない、(e) ダークの Lamp が地に埋もれない。
- [ ] **Step 6: コミット** — `web: dashboard with request tick strip and key lamp table`

---

### Task 7: キー画面（追加・マスク一覧・テスト・有効 / 無効・削除）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/keys/{KeysScreen,AddKeyDialog,KeyRow,useKeys,secretForm}.ts(x)`
- Modify: `src/app/router/routes.tsx`（`#/keys`。ラックでは「プロバイダー」の下位項目として同じセクションに入れる）、`src/i18n/*.json`
- Test: `src/features/keys/*.test.tsx`

**Interfaces:**

- Consumes: `client.listKeys` / `createKey` / `testKey` / `enableKey` / `disableKey` / `deleteKey`、`Schemas['Key']`、`AdminApiError`（409 `already_exists` / `in_use`（`references`）/ `not_stored_by_relay`、422、504 `keychain_timeout`）
- Produces:

  ```ts
  // secretForm.ts — 秘密入力の唯一の窓口。値を保持するのは `submit` の呼び出し中だけ
  export function useSecretSubmit(): {
    inputRef: RefObject<HTMLInputElement>; // 非制御。React の state に値を載せない
    submit(opts: {
      name: string;
      replace?: boolean;
    }): Promise<
      { ok: true; key: Schemas['Key'] } | { ok: false; error: AdminApiError | NetworkError }
    >;
    // 入力欄から値を読み → client.createKey → finally で inputRef.current.value = '' にして、読み取った変数も破棄する
    clear(): void;
  };
  export type AssistantSafeKey = Pick<
    Schemas['Key'],
    'id' | 'name' | 'scheme' | 'disabled' | 'orphan'
  > & { state: LampState }; // masked / ref を持たない（Phase 2b 用）
  export function toAssistantSafeKey(k: Schemas['Key']): AssistantSafeKey;
  ```
  - 画面: ストリップの一覧（名前（Mono）、`scheme`、`backend`（keychain / file）、`masked`（`…abcd`、無い場合は「未解決」）、使用中のプロバイダー、`Lamp`（有効 / 無効 / 孤立）、操作: 「接続を確かめる」（`:test`、結果は `ProbeResult.class` をラベル + 形で）、「無効にする」/「有効にする」、「削除」（保存したキーのみ。`env:` / `file:` は削除不可の説明）。`orphan` は「どのプロバイダーも使っていません」。
  - 追加ダイアログ: 名前（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` をクライアントでも検証、ただし**サーバー側の `problems` を正とする**）、値（`type=password`、貼り付け可、表示 / 非表示の切り替えは**付けない**）、「キーを保存して接続を確かめる」。`backend:"file"` が返ったら「OS のキーチェーンが使えないため、権限 0600 のファイルに保存しました」の注意を出す。409 `already_exists` は「置き換える」確認 → `replace:true`。504 は「保存は完了している場合があります。一覧を更新して確認してください」+ 一覧再取得。**値が画面・スクリーンショット・エラーに出ない**。
  - ダイアログを閉じる・画面遷移・アンマウントのときも `clear()`。

- [ ] **Step 1: 失敗するテストを書く**
  - `secretForm.test.tsx`: `it('clears the input after success')`、`it('clears the input after a 422, 409, 504 and a network failure')`（4 経路）、`it('never stores the value in the mutation cache or query cache')`（`queryClient.getMutationCache().getAll()` と `getQueryCache()` を `JSON.stringify` して値を探す）、`it('does not render the value anywhere in the DOM')`（`document.body.innerHTML` と全 input の `value`）、`it('does not log the value')`（`console.*` を spy）、`it('input is type=password with autocomplete=off')`、`it('unmount clears the field')`
  - `AddKeyDialog.test.tsx`: `it('shows the server problems for the name without echoing the value')`、`it('offers replace on 409 already_exists and sends replace:true')`、`it('warns when backend is file')`、`it('after 504 refreshes the list and says it may have completed')`、`it('traps focus and returns it to the trigger')`
  - `KeysScreen.test.tsx`: `it('shows masked as …abcd and **** for short values')`（サーバー値をそのまま表示。クライアントで再マスクしない）、`it('does not offer delete for env: and file: keys')`、`it('disable then enable calls the endpoints and refreshes the lamp')`、`it('in_use delete shows which providers use the key')`、`it('test result shows class label and shape')`、`it('disables mutating actions while the connection is lost')`、`it('toAssistantSafeKey drops masked and ref')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test keys` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) キー 0 件の空状態（次の操作への誘導）、(b) 追加ダイアログ（入力前 / 422 エラー / 409 置き換え確認）で**値の入力欄が `•` のみ**でありスクリーンショットに値が写らない（送信後の画面にも無い）、(c) 8 件の一覧にクールダウン中・invalid・無効・孤立・`file` バックエンドが混在、(d) ダークのダイアログのコントラスト、(e) 日本語の確認文が 72 文字以内の行長。
- [ ] **Step 6: コミット** — `web: keys screen — write-only add, masked list, test, enable/disable, delete`

---

### Task 8: プロバイダー画面（種類別フォーム・保存と同時の疎通確認）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/providers/{ProvidersScreen,ProviderForm,providerTypes,ProviderRow,useProviders}.ts(x)`
- Modify: `src/app/router/routes.tsx`、`src/i18n/*.json`
- Test: `src/features/providers/*.test.tsx`

**Interfaces:**

- Consumes: `client.listProviders` / `getProvider` / `createProvider` / `putProvider` / `deleteProvider` / `testProvider`、`client.listKeys()`（キー選択肢。`name` と `scheme` のみ使い `masked` は使わない）、`spec/config.schema.json` の `Provider`（`type` の enum: `openai-compat` `anthropic` `gemini` `tavily` `brave` `serper` `openai-image` `bfl` `stability` `imagen` `luma` `veo` `fake`、`base_url`、`keys`、`headers`、`fake`）、`AdminApiError`（`in_use` の `routes` / `aliases`、422 `problems[].path`）
- Produces:

  ```ts
  // providerTypes.ts — 種類ごとの必要項目だけを出すフォーム定義（UI デザイン計画: 「種類を選ぶと必要項目だけのフォーム」）
  export interface ProviderTypeDef {
    type: ProviderType;
    category: 'chat' | 'search' | 'image' | 'video';
    labelKey: string;
    baseUrl: 'required' | 'optional' | 'none';
    keys: 'one' | 'many';
    helpKey: string;
    devOnly?: boolean;
  }
  export const PROVIDER_TYPES: ProviderTypeDef[]; // chat は openai-compat / anthropic / gemini。fake は devOnly（`import.meta.env.VITE_FRAPTO_E2E === '1'` のときだけ表示。本番ビルドには出ない）
  // search / image / video の種類は一覧で読み取り表示し、編集は「設定エディタで編集」（#/settings）へ誘導する【計画時の判断】
  export function toRequest(form: ProviderFormValues): Schemas['ProviderRequest']; // keys は ref 文字列（keychain:<name> 等）のみ。平文は型で作れない
  export function problemsToFields(ps: Problem[]): Record<string, string>; // "keys[0]" 等のパスをフォーム項目へ
  ```
  - 画面: ストリップ行（id（Mono）、種類、base_url、キー名の列、`status` ランプ（`healthDeep().providers[]`）、操作: 「接続を確かめる」「編集」「削除」）。追加 / 編集フォーム: 種類 → 必要項目のみ（`id`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`、`base_url`、キーはドロップダウンで既存のキーを選ぶ。選択肢に「新しいキーを追加…」があり Task 7 のダイアログを開く。**キー値を入力する欄はこのフォームには無い**）。ボタン「プロバイダーを保存して接続を確かめる」: `createProvider` → `testProvider` → 結果をその場に表示（`ok` / `class` / `latency_ms` / キーごと）。テストに失敗しても保存は残り、直し方（`auth` →「キーの値を確認して、もう一度保存してください」など、クラスごとの文言表）を示す。削除は `409 in_use` で参照しているルート / エイリアスの一覧を表示。`PUT` は `If-Match` 任意だが、取得時の `etag` があれば付ける。412 は Task 10 と同じ `PreconditionConflict` ダイアログ（本タスクで `src/app/conflict/PreconditionConflict.tsx` を作り、Task 10 / 11 が再利用する）。
  - `PreconditionConflict`: `props { mine: unknown; theirs: unknown; render: (v) => ReactNode; onKeepMine(): void; onTakeTheirs(): void }`（「サーバーの最新」と「自分の変更」を並べる。どちらも選ばずに閉じられる）。

- [ ] **Step 1: 失敗するテストを書く**
  - `providerTypes.test.ts`: `it('lists every chat type in the schema enum')`（`spec/config.schema.json` を読んで enum と比較。search / image / video は「読み取りのみ」の集合として網羅確認）、`it('hides fake unless the e2e flag is set')`、`it('toRequest only produces references')`（`sk-` 形式の文字列は型エラー + 実行時に拒否）、`it('problemsToFields maps keys[0] and base_url')`
  - `ProviderForm.test.tsx`: `it('shows only the fields the type needs')`、`it('has no input that accepts a key value')`（全 input の type / name を走査）、`it('saves then tests and shows the probe result inline')`、`it('keeps the provider when the test fails and explains how to fix by class')`（`auth` `rate_limited` `unreachable` の表）、`it('shows 422 problems next to the right field without echoing input')`、`it('id pattern is validated before submit')`
  - `ProvidersScreen.test.tsx`: `it('delete in_use lists routes and aliases')`、`it('412 opens the conflict dialog with both versions')`、`it('read-only rows for search/image/video types link to the settings editor')`、`it('empty state offers the first provider')`、`it('status lamp comes from healthDeep and has a label')`
  - `PreconditionConflict.test.tsx`: `it('shows mine and theirs side by side')`、`it('closing without choosing keeps both untouched')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test providers` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) 0 件の空状態、(b) 種類ごとにフォームの項目数が変わって見える（openai-compat / anthropic / gemini）、(c) 保存 + テスト結果（成功 / `auth` 失敗 / `rate_limited`）がフォーム内に収まり、色だけで区別されていない、(d) 12 プロバイダーの一覧、(e) 競合ダイアログの 2 列がダーク・900px で崩れない。
- [ ] **Step 6: コミット** — `web: providers screen with type-specific forms, save-and-test and conflict dialog`

---

### Task 9: ルート画面 ①（パッチ盤の描画・ルート一覧・読み取り）

**UI タスク（主役。UI デザイン計画 §3「主役」。最も凝る）**: 共通 UI 手順を実行する。実装前に、コードの曲線・端子・入口の見た目を 2 案スケッチして（実装者の判断で選ぶ。両案を commit 本文に記録）から作る。

**Files:**

- Create: `apps/relay-desktop/src/features/routes/{RoutesScreen,Patchbay,Inlet,TargetJack,CordLayer,layout,useRoutes,SimulateSlot}.ts(x)`
- Modify: `src/app/router/routes.tsx`（`#/routes`、`#/routes/:name`）、`src/i18n/*.json`
- Test: `src/features/routes/*.test.tsx`

**Interfaces:**

- Consumes: `client.listRoutes()`（`Route {name, category, strategy, targets[{model, provider?, max_daily_usd?}]}` + `warnings`）、`client.healthDeep().routes[]`（ターゲットごとの breaker 状態・利用可能なキー数）、`Cord` / `cordPath` / `Lamp` / `Strip`（Task 4）
- Produces:

  ```ts
  // layout.ts — 純関数。DOM 計測を入力にして SVG の端点を決める
  export interface Anchor {
    id: string;
    x: number;
    y: number;
  }
  export function computeCords(
    inlets: Anchor[],
    jacks: Anchor[],
    links: { inlet: string; jack: string; order: number }[],
  ): { id: string; d: string; order: number; labelAt: Point }[];
  export function jackStateOf(target: Schemas['TargetHealth'] | undefined): LampState; // closed → ok、open/half_open → cooling、キー無し → down、全キー無効 → disabled
  // Patchbay: <Patchbay route={Route} health={RouteHealth} readOnly? onChange?(targets) />  （Task 10 が onChange と並べ替えを足す）
  // SimulateSlot: 空の枠（Phase 2b）。ボタンは出さない
  ```
  - レイアウト: 左に**入口**（ルート名。複数ルートを同時に縦に並べる「パッチ盤」。クライアントが呼ぶ名前）、右に**ターゲット**（`provider/model` を `Mono`、ランプ、利用可能キー数、`max_daily_usd`）、Brass の曲線（コード）で結ぶ。ターゲットの順序 = 試行順で、各コードに番号。複数ルートがあっても同じターゲットを使い回せる（コードが交差して見える。読み取り専用のときは選択したルートのコードを強調し他は薄く）。`warnings`（例: チャットの `max_daily_usd` は未実施）は該当ターゲットの脇に注意表示。ターゲット 30 件でも縦スクロールで崩れず、コードが再描画される（`ResizeObserver` + `requestAnimationFrame` で間引く）。
  - 一覧が空: 「まだルートがありません。最初のルートを作ります」→ 作成（Task 10）へ。

- [ ] **Step 1: 失敗するテストを書く**
  - `layout.test.ts`: `it('computeCords yields one cord per link in order')`、`it('orders are 1-based and contiguous per route')`、`it('handles zero targets and duplicate targets')`、`it('is deterministic for equal inputs')`、`it('jackStateOf maps breaker/key availability to a lamp state')`（表）
  - `Patchbay.test.tsx`（jsdom: 矩形は `getBoundingClientRect` をスタブ）: `it('renders an inlet per route and a jack per target with order numbers')`、`it('exposes the order as text (1., 2., 3.) not only by cord position')`、`it('every jack has an accessible name: order, provider/model, state label')`、`it('resting (open breaker) targets render a dashed cord and the cooling lamp with label')`、`it('shows warnings next to the target')`、`it('30 targets render without throwing and the list is scrollable')`、`it('stale style when connection is lost')`、`it('respects prefers-reduced-motion for cord draw-in')`
  - `RoutesScreen.test.tsx`: `it('empty state invites creating the first route')`、`it('selecting an inlet highlights its cords and dims the others')`、`it('long model names truncate with a title and do not overflow')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test routes` → FAIL
- [ ] **Step 3: 実装する** — コードは SVG レイヤーを DOM の背後に重ね、`pointer-events: none`。入口と端子の位置は ref の矩形から。
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**（最も厳しく）。**この画面の基準**: (a) 3 ルート × 計 8 ターゲットのパッチ盤が、**汎用の「リスト + 矢印」に見えず**、交換機の語彙（端子・コード・番号札）で読める、(b) コードが文字・ランプと重ならない（DOM 計測で端子と文字の矩形が交差しないアサーション）、(c) 休止中ターゲット（Cord blue・破線 + ◐ + 「休止中」）が色なしでも分かる、(d) ターゲット 30 件・ルート 6 件で崩れない、(e) 900px・1600px の両方、ダークで Brass のコードが地に埋もれず、かつ眩しくない。
- [ ] **Step 6: コミット** — `web: routes screen — patchbay rendering with cords between inlets and targets`

---

### Task 10: ルート画面 ②（並べ替え・追加 / 削除・ETag 保存・412 競合 UX）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/routes/{useRouteEditor,RouteEditorBar,AddTargetDialog,CreateRouteDialog,reorder,saveRoute}.ts(x)`
- Modify: `src/features/routes/{Patchbay,TargetJack,RoutesScreen}.tsx`
- Test: `src/features/routes/{reorder,saveRoute,useRouteEditor}.test.ts(x)`

**Interfaces:**

- Consumes: Task 9 の `Patchbay`、Task 8 の `PreconditionConflict`、`@dnd-kit/core`（`PointerSensor`、`KeyboardSensor`、`closestCenter`）・`@dnd-kit/sortable`（`SortableContext`、`verticalListSortingStrategy`、`sortableKeyboardCoordinates`）、`client.putRoute(name, req, etag)` / `createRoute` / `deleteRoute`、`client.getConfig()`（現在の `etag` を得る。`/routes/{name}` の PUT の If-Match に使う ETag の取り方は OpenAPI の `IfMatchOptional` に従う）、`client.listProviders()`（追加候補）
- Produces:

  ```ts
  export function reorder<T>(items: T[], from: number, to: number): T[]; // 純関数。範囲外は元のまま
  export function targetsEqual(a: Target[], b: Target[]): boolean;
  export type EditorState = {
    base: Route;
    baseEtag: string;
    draft: Target[];
    dirty: boolean;
    status: 'idle' | 'saving' | 'conflict' | 'error';
  };
  export function useRouteEditor(name: string): {
    state: EditorState;
    move(from: number, to: number): void;
    add(t: Target): void;
    remove(index: number): void;
    discard(): void;
    save(): Promise<'saved' | 'conflict' | 'error'>;
    resolveKeepMine(): Promise<void>; // 最新を取り直し、自分の draft を最新の base に載せ直して再度 PUT（新しい ETag で）
    resolveTakeTheirs(): void; // draft を捨てて最新へ
  };
  ```
  - 並べ替えは**ポインター（ドラッグ）とキーボード（ターゲットにフォーカス → Space で持ち上げ → ↑↓ → Space で置く / Esc で戻す）の両方**。dnd-kit の `announcements` を i18n で日本語・英語にし、ライブ領域で「2 番目から 1 番目へ移動しました」を読み上げる。並べ替えるとコードが張り替わり番号が振り直される（150〜250ms の遷移、reduced-motion で即時）。補助ボタン「1 つ上へ / 1 つ下へ」（`aria-label` 付き）も用意する（ドラッグが困難な人向け。キーボードの代替）。
  - 保存: 「ルートの順序を保存」ボタン（draft が dirty のときだけ有効）。`PUT /routes/{name}` に取得時の `ETag` を `If-Match` で付ける。412 → `PreconditionConflict`（mine = 自分の順序、theirs = サーバーの最新の順序をパッチ盤の小型表示で並べる）。「自分の変更を最新に重ねて保存」「最新を採用して自分の変更を捨てる」「閉じる」。422 の `problems`（存在しないプロバイダーなど）はターゲット行に表示。保存後は `config.reloaded`（`source:"api"`）を待たずに楽観的に確定せず、PUT の応答の ETag で `base` を更新（イベントでの再取得は無害）。
  - 追加: 「ターゲットを追加」ダイアログ（プロバイダー → モデル。モデルは `/models` から取れれば候補、取れなければ自由入力）。作成: 「ルートを作成」（名前 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`、最初のターゲット）。削除: 確認 + `409 in_use`（`error.references.defaults` / `aliases`）を表示。
  - 離脱時（dirty でルート切替・ページ遷移）は確認する（`beforeunload` は使わない。ルーターのブロッカー）。

- [ ] **Step 1: 失敗するテストを書く**
  - `reorder.test.ts`: `it.each` 表（先頭→末尾、末尾→先頭、同じ位置、範囲外、1 件、2 件）、`it('does not mutate the input')`
  - `saveRoute.test.ts` / `useRouteEditor.test.tsx`: `it('sends If-Match with the ETag it loaded')`、`it('412 → conflict state and nothing is overwritten')`、`it('resolveKeepMine refetches, rebases the draft on the latest and PUTs with the new ETag')`、`it('resolveTakeTheirs discards the draft')`、`it('a second 412 during keep-mine returns to conflict, no loop')`、`it('422 problems map to targets by index')`、`it('save is disabled when not dirty')`、`it('discard restores the base')`、`it('concurrent save clicks send one request')`
  - `Patchbay.dnd.test.tsx`: `it('keyboard: Space, ArrowDown, Space reorders and announces the move')`、`it('keyboard: Escape cancels the move')`、`it('pointer drag reorders and renumbers cords')`、`it('move-up/move-down buttons reorder and keep focus on the moved target')`、`it('announcements are localized (ja/en)')`
  - `RoutesScreen.edit.test.tsx`: `it('leaving with unsaved changes asks for confirmation')`、`it('delete in_use shows defaults and aliases')`、`it('create route validates the name pattern before sending')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test routes` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) ドラッグ中（持ち上げたターゲット・ドロップ位置の表示・張り替え途中のコード）、(b) キーボードで持ち上げ中のフォーカスの見え方（Brass のアウトライン）、(c) dirty バー（未保存を色だけでなく文言で）、(d) 412 競合ダイアログの 2 列比較（ダーク・900px）、(e) 422 エラーのターゲット行。ドラッグ中の画面は Playwright の `mouse.down/move` で撮る。
- [ ] **Step 6: コミット** — `web: patchbay editing — dnd-kit reorder with keyboard support, ETag save and 412 conflict flow`

---

### Task 11: 設定エディタ（生 TOML / JSON・検証・差分・保存）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/config/{ConfigScreen,Editor,DiffView,useConfigEditor,tomlCheck}.ts(x)`
- Modify: `src/app/router/routes.tsx`（`#/settings`）、`src/i18n/*.json`
- Test: `src/features/config/*.test.tsx`

**Interfaces:**

- Consumes: `client.getConfig()` / `getConfigToml()` / `putConfig(etag, config)` / `putConfigToml(etag, text)` / `validateConfig(proposal)` / `diffConfig(proposal)`、CodeMirror（`@codemirror/state` `view` `lang-json` `language` `legacy-modes` の `toml`）、`smol-toml`（構文確認のみ）、`PreconditionConflict`
- Produces:

  ```ts
  export type EditorMode = 'toml' | 'json';
  export function tomlToProposal(
    text: string,
  ):
    | { ok: true; config: Schemas['Config'] }
    | { ok: false; line?: number; column?: number; message: string }; // smol-toml で JSON にして :validate / :diff の `{config}` に。保存は生テキスト（コメントを保つ）
  export function useConfigEditor(): {
    mode;
    setMode(m);
    text: string;
    setText(t): void;
    etag: string;
    verdict: { valid: boolean; problems: Problem[]; warnings: Problem[] } | null; // 入力停止 400ms 後に :validate（デバウンス、競合する応答は捨てる）
    changes: Schemas['Change'][] | null; // :diff の changes
    save(): Promise<'saved' | 'conflict' | 'invalid' | 'error'>;
    revert(): void;
  };
  ```
  - 画面: 左に CodeMirror（TOML 既定、JSON 切替。切替は現在の内容を保ったまま変換: TOML → JSON は `smol-toml` + 整形、JSON → TOML への変換は**行わず**、JSON 編集は JSON のまま保存する。**JSON 保存はコメントを失う**ことを保存ボタンの横で明示し、TOML で保存する場合はコメントが保たれる旨を表示。`docs/admin-api.md` §4）、右（900px 未満は下）に検証結果（`problems` の行リンク → エディタの該当行へ）・警告・**差分**（`changes`: `Path` / `Op` / `Before` → `After` を、追加 / 変更 / 削除を形（＋ ～ −）とラベルで）。「検証する」は自動、「変更を保存」は `valid` のときだけ有効で、押すと差分の確認 → `PUT`（`If-Match` 必須）。412 は `PreconditionConflict`（mine = 自分のテキスト、theirs = サーバーの最新のテキストを行 diff で）。422 は問題を表示。`config_has_unknown_keys`（409）は JSON 保存不可で TOML を勧める文言。`GET /config` の `valid:false`（手編集が壊れている）は上部に警告し、生 TOML を編集して直せる。
  - **平文キーの混入を防ぐ**: テキスト中に `sk-` 等の秘密に見える値があっても UI は何もしない（サーバーが 422 で拒否する）が、サーバーの `problems` を**そのまま**表示し、クライアントが入力内容を引用するメッセージを作らない。差分表示は `changes` をそのまま出す（サーバーが値を伏せる）。`?view=assistant` はこの画面では使わない（PUT するための完全な文書が必要）。
  - 大きいファイル（1 MiB 近く）でも入力が重くならない（デバウンスと `:validate` の取り消し）。

- [ ] **Step 1: 失敗するテストを書く**
  - `tomlCheck.test.ts`: `it('tomlToProposal converts valid TOML')`、`it('reports line and column for a syntax error')`、`it('keeps durations as strings')`（`"30s"` 等）、`it('empty input is a clear error')`
  - `useConfigEditor.test.tsx`: `it('validates after 400ms of silence and discards stale responses')`、`it('save sends the raw TOML text unchanged with If-Match')`（コメント行が本文に残る）、`it('JSON mode saves via putConfig and warns about losing comments')`、`it('save is disabled while invalid')`、`it('412 opens the conflict dialog with both texts')`、`it('409 config_has_unknown_keys suggests TOML')`、`it('422 problems link to lines')`、`it('does not echo the typed text in error messages')`
  - `Editor.test.tsx`: `it('is operable by keyboard and does not trap Tab (Esc then Tab leaves the editor)')`、`it('exposes an accessible name')`
  - `DiffView.test.tsx`: `it('renders added / changed / removed with shape and label')`、`it('shows nothing when there are no changes')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test config` → FAIL
- [ ] **Step 3: 実装する** — CodeMirror のテーマはトークン（CSS 変数）から作る。CSP 違反が出たら Global Constraints の手順で対処し、`docs/relay-desktop.md` に記録。
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) TOML エディタのシンタックス色が Brass 以外のトークンで構成され、ライト・ダークで可読（4.5:1）、(b) 無効な設定（行エラー）と有効 + 差分 3 件、(c) 競合ダイアログの行 diff、(d) 900px で検証 / 差分が下に回って崩れない、(e) 「JSON で保存するとコメントを失う」警告が目立つが煽らない。
- [ ] **Step 6: コミット** — `web: settings editor with raw TOML/JSON, server-side validate and diff, ETag save`

---

### Task 12: ログ（一覧・リアルタイム・試行の詳細）

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/logs/{LogsScreen,LogRow,LogDetail,AttemptTrace,useLogs,logFilters}.ts(x)`
- Modify: `src/app/router/routes.tsx`（`#/logs`、`#/logs/:id`）、`src/i18n/*.json`
- Test: `src/features/logs/*.test.tsx`

**Interfaces:**

- Consumes: `client.listLogs({route, since, errors, limit})`、`client.getLog(id)`（`attempts[{seq, target, key_name, class?, duration_ms}]`）、`request.completed` イベント、`mergeRecent`（Task 6）、`Cord` の最小の直線版を使った `AttemptTrace`
- Produces:

  ```ts
  export const LOG_PAGE = 100;
  export const LOG_MAX = 2000; // メモリ上の上限（それ以上は古いものから捨て、「さらに古いログは絞り込みで」と表示）
  export function applyFilters(rows: RequestLog[], f: LogFilters): RequestLog[]; // route / errors / 検索は route・target・id の部分一致のみ（本文は無い）
  export function attemptSummary(r: RequestLog): string; // "bad/m rate_limited → good/m ok" 形式の短い要約（i18n 前の部品を返し、表示側で整形）
  // AttemptTrace: <AttemptTrace attempts={Attempt[]} /> — 1 本のコードをたどる縦のトレース。各試行に target（Mono）・key_name・class ラベル + 形・duration_ms。失敗は × と理由ラベルで次へ進む
  ```
  - 一覧: ストリップ行（時刻、ルート、最終ターゲット、ステータス、遅延、フォールバックの印）。新しい `request.completed` が先頭に入る（`aria-live` の要約のみ）。スクロール位置を読んでいる最中は自動で動かさず「新しい N 件」ボタン。仮想化は入れず、`LOG_MAX` + CSS `content-visibility: auto` で足りる範囲に収める【計画時の判断】。行をクリック / Enter で右（900px 未満は全画面）に詳細（`AttemptTrace`、トークン数、コスト、`usage_estimated`）。**本文（プロンプト）は存在しない**ので表示しない。
  - 空状態: 「まだログがありません」+ テストチャットへの誘導。

- [ ] **Step 1: 失敗するテストを書く**
  - `logFilters.test.ts`: 表（route 完全一致、`errors` のみ、部分一致、空）、`it('caps at LOG_MAX')`
  - `LogsScreen.test.tsx`: `it('prepends live rows without moving the scroll when the user is reading')`、`it('shows a "N new" button instead of jumping')`、`it('failed rows have a × shape and a class label')`、`it('fallback rows show the fork marker')`、`it('2000 rows render under the content-visibility rule without layout overflow')`、`it('empty state links to the test chat')`、`it('deep link #/logs/:id opens the detail and fetches getLog')`
  - `AttemptTrace.test.tsx`: `it('lists attempts in seq order with class labels, not colors only')`、`it('highlights the final successful attempt')`、`it('long target names wrap')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test logs` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) 0 / 20 / 2000 件、(b) 詳細の試行トレース（429 → 成功、3 連続失敗、全滅 503）がコードをたどる表現で、ダッシュボード・パッチ盤と同じ語彙、(c) 日本語・英語の長い `class` ラベルが切れない、(d) 900px の全画面詳細。
- [ ] **Step 6: コミット** — `web: logs screen with live rows and attempt trace detail`

---

### Task 13: テストチャットと初回オンボーディング・空の状態

**UI タスク**: 共通 UI 手順を実行する。

**Files:**

- Create: `apps/relay-desktop/src/features/test/{TestChatScreen,useTestChat}.ts(x)`, `src/features/onboarding/{FirstRun,steps,useSetupProgress}.ts(x)`
- Modify: `src/features/dashboard/DashboardScreen.tsx`（プロバイダー 0 件のとき `FirstRun` を出す）、各画面の `EmptyState` 文言、`src/i18n/*.json`
- Test: `src/features/test/*.test.tsx`, `src/features/onboarding/*.test.tsx`

**Interfaces:**

- Consumes: `client.chat({model, messages})`（`X-Frapto-Request-Id` / `X-Frapto-Target` / `X-Frapto-Fallback-Reason`）、`client.getLog(requestId)`（試行の経過）、`listRoutes()`、`AttemptTrace`（Task 12）。【計画時の判断】テストチャットは spec §13 Phase 2 の完了条件（キー登録 → ルート作成 → **テストチャット** → フォールバックの確認）に必要なので、利用者の指定したスコープ一覧に無かったが本計画に含める。ストリーミングはせず（非ストリーミングの 1 往復）、画像・ツール・履歴は持たない。
- Produces:

  ```ts
  export function useTestChat(): {
    send(route: string, text: string): Promise<void>;
    result: null | {
      content: string;
      status: number;
      requestId: string;
      target?: string;
      fallbackReason?: string;
      log?: RequestLog;
    };
    busy: boolean;
    error?: AdminApiError | NetworkError;
  };
  export type SetupStep = 'key' | 'provider' | 'route' | 'test';
  export function setupProgress(args: {
    keys: Key[];
    providers: Provider[];
    routes: Route[];
    logs: RequestLog[];
  }): { current: SetupStep | 'done'; done: SetupStep[] }; // サーバー状態から導出。ローカルに進捗を保存しない
  ```
  - テストチャット: ルート選択（`defaults.chat` が既定）、メッセージ入力（既定の短い文）、「テストチャットを送る」。結果: 応答本文、ヘッダーから「どのターゲットで成功したか」「なぜフォールバックしたか」、続けて `getLog` の `AttemptTrace`（1 本のコードをたどり、失敗した試行に理由ラベルを付けて次へ進む）。ルートが無い場合は作成へ誘導。503（全滅）は `attempts` を見せて直し方を書く。**メッセージ本文はログ・Query キーに入れない**（入力は送信後に入力欄に残すが、キャッシュには載せない）。
  - オンボーディング: プロバイダー 0 件 / ルート 0 件 / キー 0 件のとき、ダッシュボードの代わりに 4 ステップ（キーを追加 → プロバイダーを追加 → ルートを作る → テストチャットを送る）。各ステップは既存のダイアログ（Task 7、8、10）を開く。進捗は `setupProgress` で導出（ブラウザ側に保存しない）。完了したら閉じて通常のダッシュボード。一度でも設定があれば出さない（手編集済みの設定を持つ利用者に出さない）。

- [ ] **Step 1: 失敗するテストを書く**
  - `setupProgress` の表（空 / キーのみ / キー + プロバイダー / + ルート / + ログ 1 件 / 手編集で provider とルートだけある）
  - `TestChatScreen.test.tsx`: `it('sends to the selected route and shows content, target and fallback reason')`、`it('shows the attempt trace for a fallback')`、`it('503 shows attempts and a fix hint')`、`it('does not put the message in query keys or console')`、`it('disables send while busy and while the connection is lost')`、`it('offers route creation when there are no routes')`
  - `FirstRun.test.tsx`: `it('shows step 1 when everything is empty')`、`it('advances as server state changes (via events)')`、`it('is not shown when providers exist')`、`it('each step opens the existing dialog')`、`it('has no stored progress: localStorage unchanged')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop test test onboarding` → FAIL
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 成功を確認する** — `pnpm --filter relay-desktop test && pnpm -r typecheck && pnpm lint`
- [ ] **Step 5: スクリーンショット批評**。**この画面の基準**: (a) 初回の 4 ステップ（0 / 1 / 2 / 3 完了）、(b) テストチャットのフォールバック結果（429 → 成功）と全滅（503）、(c) 空の状態の文言がすべて「次の操作」への誘導になっている（全画面の空状態を一覧で撮って比べる）、(d) ウィザード臭（大きな丸い番号 + 緑のチェックの定型）に寄っていない: 番号札・端子の語彙で作る。
- [ ] **Step 6: コミット** — `web: test chat with attempt trace and first-run onboarding`

---

### Task 14: Tauri 2 の殻（`relay-link` クレート・sidecar の起動 / アタッチ・CSP・capabilities）【UNVERIFIED】

**Files:**

- Create: `apps/relay-desktop/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/default.json,src/main.rs,src/lib.rs}`, `apps/relay-desktop/src-tauri/relay-link/{Cargo.toml,src/lib.rs}`, `apps/relay-desktop/src-tauri/Cargo.lock`（`relay-link` を含むワークスペースで生成）, `docs/relay-desktop.md`
- Modify: `.github/workflows/desktop.yml`（`tauri` ジョブの `if` を外す）、`apps/relay-desktop/src/app/connection/tauriSource.ts`（invoke 名の確定）、`apps/relay-desktop/src/csp.test.ts`（`tauri.conf.json` との一致）
- Test: `relay-link` の `cargo test`（**この環境で実行できる**）、`csp.test.ts`、CI の `tauri` ジョブ（検証は CI）

**Interfaces:**

- Consumes: spec §4.1（ディレクトリ）、§4.2（`relay.json`: `version` `pid` `base_url` `token` `relay_version` `mode` `started_at`、環境変数 `FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN` が最優先、`FRAPTO_HOME`）、§6.1（アタッチ優先・無ければ sidecar 起動・ウィンドウを閉じても Relay は止めずトレイ常駐・「終了」で自分が起動した Relay だけ停止）。**実装前に Go 側の `relay/internal/discovery/` と `relay/internal/paths/`（実際のパッケージ名は `grep -rn "relay.json" relay/internal` で確認）を読み、パス解決とスキーマを一致させる。**
- Produces（`relay-link`: tauri 非依存の純ロジック。ここは TDD で書き、本環境で `cargo test` する）:

  ```rust
  pub struct Discovery { pub version: u32, pub pid: u32, pub base_url: String, pub token: Token, pub relay_version: String, pub mode: String, pub started_at: String }
  pub struct Token(String);   // Debug / Display は "[redacted]"。`reveal(&self) -> &str`
  pub fn parse_discovery(bytes: &[u8]) -> Result<Discovery, LinkError>        // version != 1 は UnsupportedVersion
  pub fn validate_loopback(base_url: &str) -> Result<(), LinkError>           // http://127.0.0.1:* / localhost / [::1] のみ。それ以外は拒否（トークンを他所へ送らない）
  pub fn run_dir(env: &dyn EnvLookup, os: Os) -> PathBuf                      // FRAPTO_HOME → <home>/run、無ければ OS 既定（spec §4.1 の表）
  pub fn read_discovery(path: &Path) -> Result<Discovery, LinkError>          // Unix では 0600 でなければ警告（読めるが `perm_warning: bool`）
  pub enum Attach { Attached(Discovery), NoRelay }
  pub fn decide_attach(d: Option<Discovery>, health_ok: bool) -> Attach
  ```

  Tauri 側のコマンド（`src/lib.rs`。**ビルド不可**）: `relay_connection() -> {base_url, token, mode, owned}`（環境変数 → `relay.json` → 無ければ sidecar を `frapto-relay serve` で起動して `relay.json` の出現を最大 10 秒待つ → 以降 `owned = true`）、`relay_reconnect()`（`relay.json` を再読込。トークン回転後用）、`relay_start()`、`relay_quit()`（`owned` のときだけ子プロセスを終了）。トレイ: 「表示」「終了」のみ（Phase 2b で自動起動を足す）。ウィンドウの閉じるボタン → 隠すだけ。sidecar は `tauri-plugin-shell` の `sidecar("frapto-relay")` を **Rust 側からのみ**起動し、**WebView には shell プラグインの権限を一切与えない**。
  `capabilities/default.json`: `core:default` と、自作コマンドの許可（`relay_connection` など）だけ。`fs`・`shell`・`http`・`opener`・`dialog` のプラグイン権限なし（トークンは Rust → invoke で渡すので WebView にファイルアクセスは不要）。`tauri.conf.json`: `app.security.csp` = `csp.ts` と同一、`assetProtocol` 無効、`dangerousDisableAssetCspModification` を使わない、`bundle.externalBin: ["binaries/frapto-relay"]`、`bundle.targets` は Phase 配布（§14）に合わせ `all`、`productName: "Frapto Relay"`。`binaries/` に置くバイナリのビルドは `scripts/prepare-sidecar.mjs`（`go build -o apps/relay-desktop/src-tauri/binaries/frapto-relay-<target-triple>[.exe] ./relay/cmd/frapto-relay`、`rustc -vV` の host triple を使う。Windows は `.exe`）。

- [ ] **Step 1: 失敗するテストを書く**（`relay-link` の `#[cfg(test)]` と `csp.test.ts`）
  - `parses_valid_discovery`、`rejects_unknown_version`、`rejects_malformed_json_without_echoing_content`（エラー文字列に token が含まれない）、`token_debug_and_display_are_redacted`、`validate_loopback_accepts_127_localhost_ipv6`、`validate_loopback_rejects_lan_and_public_hosts`、`run_dir_prefers_frapto_home`、`run_dir_linux_xdg_runtime_then_data_run`、`run_dir_macos`、`run_dir_windows`（OS 別の表。`EnvLookup` をスタブ）、`read_discovery_warns_on_loose_permissions`（Unix）、`decide_attach_requires_health`、`stale_discovery_without_health_is_no_relay`
  - `csp.test.ts`: `it('tauri.conf.json csp equals csp.ts')`、`it('capabilities grant no fs/shell/http plugin permissions')`（JSON を読んで許可リストを検査）、`it('tauri.conf.json has no asset protocol and no dangerous CSP flags')`
- [ ] **Step 2: 失敗を確認する** — `cd apps/relay-desktop/src-tauri && cargo test -p relay-link` → FAIL、`pnpm --filter relay-desktop test csp` → FAIL
- [ ] **Step 3: 実装する** — `relay-link` を先に完成させ、`cargo test` が通ることをこの環境で確認。次に tauri 側（`lib.rs` の薄い配線）を書く。**tauri 側は `cargo check` できないので、`relay-link` の関数を呼ぶだけに保ち、独自ロジックを置かない。** ファイル先頭と `docs/relay-desktop.md` に `UNVERIFIED: the Tauri shell was written without being built or run (no WebKit/GTK in the authoring environment); CI is the first verification` を書く。
- [ ] **Step 4: 成功を確認する** — `cargo test -p relay-link`（本環境）、`pnpm --filter relay-desktop test`、`pnpm lint`。**tauri のビルドは実行しない**（実行できないことを followups に記録）。CI の `tauri` ジョブの結果は push 後に確認し、`Cargo.lock` が更新されたら取り込む。
- [ ] **Step 5: コミット** — `desktop: tauri shell (unverified) with relay-link discovery crate, sidecar attach/spawn, strict CSP and minimal capabilities`

---

### Task 15: E2E ハーネス（実 Relay バイナリ + fake プロバイダー）と通しフロー

**Files:**

- Create: `apps/relay-desktop/playwright.config.ts`, `apps/relay-desktop/e2e/support/{relay.ts,fixtures.ts,shoot.ts,csp.ts,secrets.ts}`, `apps/relay-desktop/e2e/tests/{flow.spec.ts,connection.spec.ts,secrets.spec.ts,patchbay.spec.ts,config.spec.ts}`
- Modify: `apps/relay-desktop/vite.config.ts`（`VITE_FRAPTO_E2E=1` でビルドした preview を `127.0.0.1:4173` で配る）、`.github/workflows/desktop.yml`（e2e ジョブ）
- Test: 上記 Playwright スペック

**Interfaces:**

- Consumes: `relay/test/e2e/e2e_test.go` の `startRelay` と同じ手順（ビルド → `FRAPTO_HOME` → `serve` → `run/relay.json` の出現を待つ）、`docs/admin-api.md` の設定例、Admin API（Task 12 の Go E2E と同じ前提）
- Produces:

  ```ts
  // e2e/support/relay.ts
  export interface RunningRelay {
    baseUrl: string;
    token: string;
    home: string;
    stdout(): string;
    stderr(): string;
    restart(): Promise<void>;
    kill(): Promise<void>;
    rotateToken(): Promise<void>; // `frapto-relay token rotate`（SIGHUP）
    editConfigFile(text: string): Promise<void>; // 手編集の再現
  }
  export async function startRelay(opts: {
    config: string;
    env?: Record<string, string>;
  }): Promise<RunningRelay>; // ワーカー内で go build を 1 回だけ（globalSetup）
  // e2e/support/fixtures.ts: test.extend<{ relay: RunningRelay; connected: Page }> — `connected` は UI の手動接続フォームに URL とトークンを入力して接続済みの Page
  // e2e/support/csp.ts: ページの 'securitypolicyviolation' と pageerror / console.error を収集し、あれば afterEach で失敗
  // e2e/support/secrets.ts: 以降の全スペックの afterEach に入れる走査（下記）
  ```
  - 基本設定（`version = 1` + `[server] listen = "127.0.0.1:0"` + `allowed_origins = ["http://127.0.0.1:4173"]`、プロバイダー無し）。フロー用に `fake` スクリプトの 2 プロバイダー（`bad`: `["429"]`、`good`: `["ok"]`）は UI から作る。

- [ ] **Step 1: 失敗するテストを書く**
  - `flow.spec.ts` `test('GUI only: key → providers → route → test chat → fallback visible')`: (1) 空の設定で起動し手動接続 → ダッシュボードにオンボーディング → (2) キー `demo`（値 `sk-e2e-ui-VALUE-0123456789`）を追加、一覧に `…6789` → (3) プロバイダー `bad`（fake, `["429"]`）と `good`（fake, `["ok"]`）を作成して接続確認 → (4) ルート `main`（`bad/m` → `good/m`）を作成し、`defaults.chat` を設定エディタで `main` にする → (5) テストチャットで送信 → 応答と「`bad:rate_limited` からフォールバック」の表示 → (6) ログ画面に行が現れ、詳細の試行が 2 件（`bad/m` が `rate_limited`、`good/m` が成功）、キー `demo` → (7) ダッシュボードの帯にフォールバックの目盛が増え、キーのランプが `bad` で休止中 → (8) キーを無効にして再送すると 503 と `key_disabled`、有効に戻すと成功
  - `connection.spec.ts`: `test('relay killed: banner, stale data, disabled mutations, auto-recovery after restart')`（`relay.kill()` → 5 秒以内に接続断バナー・最後の値が薄く残る・変更ボタン無効 → `restart()` 後に自動復帰して値が取り直される。ポートが変わる場合は手動で再接続する説明が出る）、`test('token rotation reconnects without losing the page')`（`rotateToken()` → 手動接続モードでは `auth_failed` の案内になり、新しいトークンを入力して復帰する。Tauri モードの自動 `refresh` はユニットテスト + 手動チェックリスト）、`test('foreign origin is refused: UI served from another port shows a clear error')`
  - `secrets.spec.ts`: `test('no key value anywhere in the page after the key flow')`（`page.content()`・全フレーム・`localStorage`・`sessionStorage`・`document.cookie`・IndexedDB 名・コンソールログ・HAR のレスポンス本文に `sk-e2e-ui-VALUE-0123456789` が無い。リクエスト本文にだけ存在する）、`test('token is not in any URL, storage, console output or DOM')`（`page.url()`、すべてのリクエスト URL とそのクエリ、WebSocket の URL、ストレージ、コンソール）、`test('relay stdout/stderr/relay.db/config.toml never contain the key value')`、`test('only schibsted and martian fonts load, all from the app origin')`（`page.on('request')` で外部ホストへのリクエストが 0 件 = `127.0.0.1:4173` と Relay の URL のみ）、`test('CSP: no securitypolicyviolation during the whole flow')`
  - `patchbay.spec.ts`: `test('keyboard-only reorder persists via ETag save')`（`Tab` → Space → `ArrowDown` → Space → 保存。`config.toml` を `go` 側ではなく Admin API の `GET /routes/main` で確認）、`test('stale save → 412 conflict dialog, keep-mine rebases')`（別クライアントが `PUT /routes/main`）、`test('drag with the pointer reorders')`
  - `config.spec.ts`: `test('TOML save keeps comments, JSON save warns')`、`test('hand edit makes the file invalid: warning shown, running config keeps working')`（`editConfigFile` で壊す → 画面の警告と、チャットは動く）、`test('412 when the file was hand-edited after load')`
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop e2e` → FAIL（ハーネス・画面の配線の不足）
- [ ] **Step 3: ハーネスを書き、通す** — 不具合は該当タスクの原因箇所を直し、回帰テスト（ユニット）をそのタスクのテストへ足す。Admin API 側の不具合は直さず followups に書く。
- [ ] **Step 4: 成功を確認する** — `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop e2e`（3 回連続で安定）、`pnpm -r test`、`pnpm lint`
- [ ] **Step 5: コミット** — `web: playwright e2e against the real relay binary — GUI-only fallback flow, secrets, connection loss, conflicts`

---

### Task 16: スクリーンショット総点検・アクセシビリティ・キーボード・NOTICE・文書・完了処理

**UI タスク**: 共通 UI 手順の最終版。**全画面 × 4 組（`light|dark` × `ja|en`）× 3 幅（900 / 1280 / 1600）= 画面ごとに 12 枚**を、実 Relay（Task 15 のハーネス）の実データ（フォールバック履歴・休止中のキー・競合・空状態）で撮り、一枚ずつ `Read` で見て批評する。

**Files:**

- Create: `apps/relay-desktop/e2e/tests/{matrix.spec.ts,a11y.spec.ts,keyboard.spec.ts}`, `docs/relay-desktop.md`（開発・ビルド・E2E の実行方法、CSP の理由、未検証の範囲、セキュリティ前提）, `docs/superpowers/plans/2026-12-20-relay-phase-2a-2-desktop-ui-followups.md`
- Modify: `NOTICE`（最終確認）, `docs/quickstart.md`（Relay Desktop へのリンクを 1 行）, `CLAUDE.md`（JS のコマンド、「Current plan」を本計画へ）, `README.md`（必要なら 1 行）

**Interfaces:**

- Consumes: Task 4〜15 のすべて
- Produces: `shoot(page, name, matrix)` の完成形（`e2e/support/shoot.ts`）、レビュー記録（followups）

- [ ] **Step 1: 失敗するテストを書く**
  - `a11y.spec.ts`: 全画面（ダッシュボード / プロバイダー / キー / ルート / 設定 / ログ / テスト / 接続断 / 空状態 / 各ダイアログ）を light・dark で `AxeBuilder`（`wcag2a`, `wcag2aa`, `wcag21aa`）にかけ違反ゼロ。例外（既知の誤検出）は理由付きで 1 箇所の表に集約し、増やすときは followups に書く。
  - `matrix.spec.ts`: 全画面 × 12 組で `scrollWidth <= clientWidth`（横スクロール無し）、主要要素の矩形が重ならない（ラック / 本文 / アシスタント枠、パッチ盤のコードと文字）、`prefers-reduced-motion: reduce` で点灯演出が起きない（アニメーション中の要素が 0）。画像は `__shots__/` に出力。
  - `keyboard.spec.ts`: 初回起動から「キー追加 → プロバイダー追加 → ルート作成 → 並べ替え → 保存 → テストチャット」を**マウスを使わず**に完了できる。すべてのダイアログで Tab が循環し、Esc で閉じ、フォーカスがトリガーに戻る。フォーカスインジケーターが全インタラクティブ要素で `outline-width >= 2px`。
  - `NOTICE` 検査（`pnpm check:notice` が CI に入っていること）
- [ ] **Step 2: 失敗を確認する** — `pnpm --filter relay-desktop e2e a11y matrix keyboard` → 見つかった違反で FAIL
- [ ] **Step 3: 直す** — 撮影 → `Read` で全画像を見る → 批評 → 修正 → 再撮影。批評の記録（画面 × 組ごとに「問題 / 直した / 許容した」）を followups の「UI レビュー記録」に書く。UI デザイン計画の「5. 見直し」の表の 6 項目（クリーム + セリフ、近黒 + 蛍光、新聞風、同寸カード + 影、大文字ラベル、大きな数字）に寄っていないかを**画像で**再確認する。
- [ ] **Step 4: 成功を確認する** — `pnpm install --frozen-lockfile && pnpm lint && pnpm -r typecheck && pnpm -r test && pnpm gen:api && git diff --exit-code && pnpm --filter relay-desktop build && pnpm check:notice && PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter relay-desktop e2e`、`cd apps/relay-desktop/src-tauri && cargo test -p relay-link`、Go 側に変更が無いこと（`git diff --stat -- relay/` が空）。
- [ ] **Step 5: followups を書く** — 持ち越し、受け入れ済みのトレードオフ、Admin API への発見事項、**Tauri が未検証であること（CI の結果の欄）**、手動受け入れの結果欄（1c / 2a-1 の followups と同じ形式）。
- [ ] **Step 6: コミット** — `web: full-matrix screenshot review, accessibility and keyboard audit, docs and followups`

---

## 完了条件（Phase 2a-2、フェイクと実バイナリで自動検証）

- [ ] `pnpm install --frozen-lockfile`、`pnpm lint`、`pnpm -r typecheck`、`pnpm -r test`、`pnpm gen:api && git diff --exit-code`、`pnpm --filter relay-desktop build`、`pnpm check:notice` がすべて通る。依存は Tech Stack の固定バージョンのみ。Go のコードに差分が無い。
- [ ] `pnpm --filter relay-desktop e2e`（実 `frapto-relay` バイナリ + `fake`）の `GUI only: key → providers → route → test chat → fallback visible` が通る。これが spec §13 Phase 2 の完了条件（ターミナル不要で、キー登録 → ルート作成 → テストチャット → フォールバックの確認）の、WebView 抜きの機械検証。3 回連続で安定。
- [ ] Review Focus の 5 項目それぞれに、対応するテストが存在して通る。
- [ ] セキュリティ: E2E の `secrets.spec.ts`（キー値・トークンがページ / ストレージ / URL / コンソール / Relay の出力・DB・設定ファイルに無い、外部ホストへの通信が 0、CSP 違反が 0）が通る。
- [ ] `axe`（light / dark、全画面・全ダイアログ）違反ゼロ。キーボードだけで主要フローが完了する。全画面 × 12 組のスクリーンショットを実際に見て批評し、記録が followups にある。UI デザイン計画の語彙（ラック・パッチ盤・ストリップ・ランプ・コード）が全画面に通っている。
- [ ] フォントは 2 つとも同梱で NOTICE に載り、リモートフォントのリクエストが無い。`ja.json` と `en.json` のキー集合が一致し、ハードコード文字列の lint が通る。
- [ ] `cargo test -p relay-link` が通る。`src-tauri/` が「UNVERIFIED」と明示され、`tauri.conf.json` の CSP が `csp.ts` と一致し、capabilities が最小である（テストで機械検証）。**Tauri の実ビルド・実行は CI と手動受け入れで検証する（この環境では未検証）。**
- [ ] 範囲外（AI アシスタント UI、シミュレーターの動き、利用量グラフ、自動起動、自動アップデート）は枠（`AssistantSlot` / `SimulateSlot` / ラックの無効項目 / `AssistantSafeKey`）だけで、機能として入っていない。

## 手動受け入れチェックリスト（実 OS・実キーチェーン・実 WebView が必要。自動テストの対象外）

結果を `2026-12-20-relay-phase-2a-2-desktop-ui-followups.md` に追記する。

- [ ] **Tauri 実ビルド**（CI のマトリクスが緑であることに加えて、各 OS で `pnpm --filter relay-desktop exec tauri build` が通り、インストーラーから起動できる）: Windows 11（WebView2）、macOS（WKWebView。署名なしの警告の開き方が README の通り）、Linux（WebKitGTK。`.AppImage` / `.deb`）。
- [ ] **sidecar**: Relay が起動していない状態でアプリを開くと、`frapto-relay serve` が起動して `relay.json` からトークンが渡され、ダッシュボードが開く。別の Relay が既に動いているとアタッチし、自分では起動しない。ウィンドウを閉じても Relay が動き続け、トレイの「終了」で**自分で起動した Relay だけ**が止まる（アタッチした Relay は止まらない）。二重起動しても `relay.lock` で 1 つだけ。
- [ ] **トークンの受け渡し**: 開発者ツール（Tauri のデバッグビルド）で、トークンが URL・`localStorage`・`sessionStorage`・コンソールに無い。`relay token rotate` で WebSocket が切れ、アプリが自動で `relay.json` を再読込して復帰する。
- [ ] **実キーチェーン**（macOS Keychain / Windows Credential Manager / Linux Secret Service）で、アプリからキーを追加 → 一覧のマスク（末尾 4 文字）→ 実プロバイダー（Groq など）で「接続を確かめる」が OK。キーチェーンがロック中は 504 の案内が出てアプリが固まらない。Secret Service が無い Linux では `file` バックエンドの注意が出る。
- [ ] **CSP / WebView**: WebView の開発者ツールのコンソールに CSP 違反が無い。`tauri://localhost`（macOS / Linux）と `http://tauri.localhost`（Windows）の両方の Origin で REST と WebSocket が通る（Relay の既定の許可 Origin）。
- [ ] **フォント / 日本語**: 3 OS で Schibsted Grotesk と Martian Mono が表示され、日本語は OS のゴシックにフォールバックして字形・行間が崩れない。オフラインで起動して見た目が変わらない。
- [ ] **ダーク / ライト / モーション**: OS の外観設定と `prefers-reduced-motion`（OS の「視差効果を減らす」）に従う。
- [ ] **スクリーンリーダー**: NVDA（Windows）または VoiceOver（macOS）で、ランプのラベル・パッチ盤の並べ替えの読み上げ（移動の通知）・ダイアログのフォーカスが妥当。
- [ ] **接続断**: ネットワーク無効化・Relay の強制終了・スリープ復帰のそれぞれで、バナーと古い表示が出て、復帰後に自動で取り直す。
- [ ] 実際の Relay（実プロバイダーのキー）で、ルートの並べ替え → 保存 → 実リクエストの試行順が変わることを `ログ` で確認。手編集した設定（コメント付き）を設定エディタで TOML 保存してコメントが残る。

## 【計画時の判断】一覧と未解決の確認事項

- **TypeScript は 5.9.3 に固定**（最新は 7.1.2 だが、`openapi-typescript@7.13.0` の peer が `typescript ^5`）。`react-i18next@18` の peer は `^5 || ^6 || ^7` なので 5.9.3 で満たされる。7.x への移行は followups の持ち越し。
- **Playwright は 1.63.0 に固定**。`/opt/pw-browsers` の Chromium は revision 1243 で、`playwright-core@1.63.0` の `browsers.json` が 1243 を要求することを確認した。最新の 1.66.1 は 1260 を要求するため、この環境ではブラウザが見つからない。CI では `playwright install chromium` で同じ 1.63.0 を入れる。
- **Web モード（開発・E2E）の接続は手動入力**（`FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN` の考え方と同じ）。トークンは URL にもストレージにも載せない（メモリのみ）。そのためリロードで再入力になる。Tauri では Rust が `relay.json` から渡すので不要。
- **Tauri の IPC でトークンを渡す**（WebView にファイル読み取り権限を与えない）。代案の `tauri-plugin-fs` / `tauri-plugin-http` は権限面を増やすので採らない。WebView からの `fetch` は Relay の CORS（`tauri://localhost` / `http://tauri.localhost`）で通る。CSP の `connect-src` は `127.0.0.1:*` と `localhost:*` のみのため、**Tauri 版は遠隔の Relay（`FRAPTO_RELAY_URL` が非ループバック）に接続できない**（トークンの送り先を限定する安全側の制約。将来必要になれば別計画）。
- **`serve` に `--mode desktop` が無い**（`relay/internal/cli/serve.go` のフラグは `--listen` と `--config` のみ。spec §6.1 の記述との差）。Rust は `frapto-relay serve` を引数なしで起動し、画面の「モード」は `healthDeep().mode`（現状 `daemon` / `embedded`）をそのまま表示する。`--mode` の追加は Go 側の別件として followups に書く（本計画では Go を変更しない）。
- **TOML の保存は生テキスト**（コメントを保つ）。検証 / 差分は `smol-toml` で JSON にして `:validate` / `:diff` の `{config}` に渡す（TOML 専用の検証エンドポイントは無い）。`smol-toml` の解釈と Go の `BurntSushi/toml` の解釈が食い違うと検証結果がずれうるので、**保存の最終判断は常にサーバー（PUT の 422）**にする。
- **search / image / video のプロバイダーは読み取り表示 + 設定エディタへ誘導**（種類別フォームは chat 3 種 + `fake`。Phase 2a の spec が chat 中心であり、フォームを全 13 種作ると 1 タスクに収まらない）。
- **テストチャットを含める**（指定のスコープ一覧には無いが、spec §13 Phase 2 の完了条件に必要）。ストリーミング・履歴・画像は持たない。
- **状態管理は TanStack Query + React コンテキストだけ**（`zustand` は入れない）。サーバーが正で、UI の局所状態はコンポーネント内。
- **ログの仮想化はしない**（`LOG_MAX = 2000` + `content-visibility: auto`）。足りなければ Phase 2b。
- **スクリーンショットはピクセル比較のゴールデンにしない**（フォント・OS 差で壊れやすい）。DOM 計測のアサーションと、人（実装者 + レビュー）が画像を見る批評で守る。画像自体はコミットしない。
- **`Cargo.lock`**: `relay-link` のワークスペースで生成して取り込み、tauri 本体の依存は CI の初回結果で確定する（crates.io には到達できるが、WebKit が無くここでは tauri をビルドできない）。
- **未解決の確認事項（実装前にオーナーが決めるものは無し。安全側の既定で進める）**: (1) 製品名・ウィンドウ名（暫定 `Frapto Relay`）、(2) アイコン画像（暫定: ランプとコード端子の自作 SVG から生成したプレースホルダー。最終のアプリアイコンはオーナーの選択）、(3) 署名なし配布時の README の文言（spec D5 の方針に従い Task 16 の docs に雛形のみ）。
