# Frapto Desktop（チャット画面）

Frapto Desktop は、動いている Relay（`frapto-relay`）につないで、モデルと話すためのデスクトップアプリです。Phase 4a で作ったのは**チャット画面だけ**です（会話の一覧、ストリーミング表示、ルートの選択、停止、途中で切れた応答の扱い、「結果不明」の扱い）。コーディング画面は Phase 4b、添付・画像・動画・検索・プロバイダー設定ウィザードは 4a-2 で、どれもまだありません。

Relay Desktop（`docs/relay-desktop.md`。鍵・プロバイダー・ルートを設定する管理画面）とは別のアプリです。Frapto Desktop は Relay Desktop のコードを使わず、Rust の `relay-link` クレートだけをパス依存で共有します。

**状態（Phase 4a 完了時点）:** ページ側（React）と保存の Rust クレートは、Vitest・Playwright（実 `frapto-relay` + 偽の上流プロバイダー）・`cargo test` で検証済みです。**Tauri シェル（`apps/desktop/src-tauri`）は、Linux でコンパイルとリンクまでしかしておらず、一度も起動していません。** 実 WebView、実 SQLite ファイルでの再起動、実 sidecar の起動、実 IME、スクリーンリーダー、Windows / macOS は未検証です。下の「検証済み / 未検証」と、`docs/desktop-acceptance.md`（手動の受け入れチェックリスト）を見てください。

## 実行方法

前提: Node 22、pnpm 10。シェルを作るときは Rust と、Linux なら WebKitGTK の開発パッケージ（`libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`）。

```sh
pnpm install --frozen-lockfile

# 1. ページだけを開発する（web モード。Tauri は要らない）
frapto-relay serve                                   # 別の端末で
VITE_WEB_MODE=1 pnpm --filter frapto-desktop dev     # http://127.0.0.1:5174

# 2. アプリとして動かす（UNVERIFIED: まだ一度も動かしていない）
node apps/desktop/scripts/prepare-sidecar.mjs        # Relay を sidecar としてビルド（git 管理外）
pnpm --filter frapto-desktop exec tauri dev          # または `tauri build --no-bundle`
```

web モードの注意:

- アドレス（ループバックのみ）とトークン（`relay.json` の `token`）を画面の欄に入力します。どちらもメモリの中だけに置かれ、再読み込みで消えます。
- Relay の設定の `allowed_origins` に `http://127.0.0.1:5174` を足してください（足さないと「Relay が許可していない」画面になります）。
- **web モードの会話はメモリだけ**です（ページを閉じると消えます）。SQLite に保存されるのは Tauri のアプリの中だけです。
- 入力欄は `VITE_WEB_MODE=1` で作ったビルドにだけ入ります。本番ビルドには入りません（`check:bundle:desktop` が調べます）。`VITE_WEB_MODE` なしのブラウザは「Relay が見つかりません」の画面になり、何も入力できません。

検査とテスト（リポジトリのルートで。どれも CI と同じもの）:

```sh
pnpm lint                                   # eslint + prettier
pnpm -r typecheck
pnpm --filter frapto-desktop test           # Vitest（jsdom）
pnpm test:scripts                           # node:test（バンドル検査、capability、sidecar 名など）
pnpm check:pins && pnpm gen:check && pnpm check:notice
pnpm --filter frapto-desktop build          # dist/。厳格な CSP、フォントは同梱
pnpm check:notice:desktop                   # 同梱フォントが NOTICE にある
pnpm check:bundle:desktop                   # ギャラリー、web モードの入力欄、Node 専用コードが dist に無い
pnpm check:shell:desktop                    # cargo check --locked（sidecar のファイルが要る）
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p desktop-store
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml -p frapto-desktop
pnpm --filter frapto-desktop e2e            # Playwright（下）
```

## E2E テスト

`pnpm --filter frapto-desktop e2e` は Playwright（Chromium、`workers: 2`、トレースなし）です。`globalSetup` が本物の `frapto-relay` を `go build` し（`FRAPTO_E2E_RELAY_BIN` があればそれを使う）、テストごとに自分の Relay と偽の上流プロバイダーを立てます。ページは web モードのビルド（`dist-e2e/`）を `vite preview` で **:4174** に、本番と同じ厳格な CSP のヘッダー付きで出します（Relay Desktop は :4173）。

- 検査の内容: ストリーミング、フォールバックの刻印、途中切断、504 / 502 / 408 / ネットワーク断（結果不明）、停止、Relay の停止と再起動、トークンのローテーション、会話の削除、`pending` の回復、axe（wcag2a / 2aa / 21aa）、キーボード、表示の規則（影なし・グラデーションなし・吹き出しなし・1 本の左端）、日本語の行長、強制カラー（エミュレーション）、200% / 400% 相当の幅、全画面の 900 / 1280 / 1600 px、秘密情報の走査、CSP 違反 0、固定の待ち（`waitForTimeout` など）の禁止。
- **秘密情報の走査**（`e2e/support/secrets.ts`）: すべてのテストで、Relay のトークンと「トークンの形の文字列」（`frl_` + 16 文字以上、または `frl_` なしの 43 文字の乱数部分）が、次の場所に無いことを確かめます。(a) 最後の**スナップショット**: URL・DOM・アクセシビリティツリー・入力値・localStorage / sessionStorage / Cookie / IndexedDB の中身 / CacheStorage の中身・`window` に足されたプロパティ・コンソール（Map / Set / Error / 型付き配列の中も）・ページのエラー・リクエストの URL・ヘッダー・本文・WebSocket・レスポンス本文（JSON、テキスト、HTML、スクリプト、octet-stream）。(b) テスト中の**記録**: ページが書いたり送ったりした値（storage、Cookie、history、クリップボード、postMessage、BroadcastChannel、Cache / IndexedDB の書き込み、`fetch` / XHR / beacon / WebSocket の本文と URL、DOM の変更、`fetch` のレスポンス本文（イベントストリームも、届く順に））。書いてすぐ消した値も、ここで見つかります。チャットのストリーム本文も走査しますが、モデルにトークンを言わせる（マスクされることを確かめる）テストだけは `chatStreamMayEcho()` で外しています。
  - **走査の限界**（見えないもの）: 暗号化・ハッシュ化された値、秘密を複数の場所に分けたもの、接続していないまま切り離された `<a download>`、`execCommand('copy')`、ドラッグ、印刷、service worker のスクリプト、`EventSource` の本文（ネットワーク層では見ない）、入力中のフィールドの値（最後のスナップショットだけ）、`frl_` の後ろが 16 文字より短い切れ端（監視している値そのものなら見つかる）。プラントした漏えいごとに「この場所を見ている」ことを `secrets.spec.ts` の対照テストが確かめています。
- **Tauri は出てきません。** シェルの `invoke` は、Node 側の代役（`e2e/support/shell.ts`）で、単体テストと同じメモリ上の `MemoryStore` につながっています。つまり E2E は「ページが正しいコマンド名と引数を使うか」を見るもので、Rust、SQLite のファイル、sidecar の起動、実 WebView は何も検証していません。
- サンドボックスでは、`HOME` / `XDG_*` / `TMPDIR` を `/tmp` の外にし、`PLAYWRIGHT_BROWSERS_PATH` を設定して実行していました。CI では `playwright install --with-deps chromium` です。止めてしまった実行は `:4174` の `vite preview` と `/tmp/frapto-e2e-bin-*` を残すことがあります。自分が起動したものだけを消してください。

## つなぎ方（Relay の見つけ方）

ページは Relay を探しません。Tauri シェル（Rust）が `relay_connection` で探し、`{base_url, token, mode}` だけを返します。順番は次のとおりです。

1. 環境変数 `FRAPTO_RELAY_URL` と `FRAPTO_RELAY_TOKEN`（両方あるときだけ。ループバックのみ）。答えなければ失敗し、勝手に別の Relay は起動しません。
2. `relay.json`（`FRAPTO_HOME` か OS ごとの実行ディレクトリ）と、`/admin/v1/health` の 200。答えのないファイルは古いものとして無視します。

見つからないと、**ゲート画面**が出ます。「Relay を起動」のボタンを**利用者が押したときだけ**、同梱の `frapto-relay serve` を sidecar として起動します（`relay_start`）。自動では起動しません。起動した Relay（`owned`）は、アプリの終了時に止めます。すでに動いていた Relay（`attached`）には触りません。止めるときは Unix なら SIGTERM、10 秒待って強制終了です。Windows は graceful な停止の手段が無く、すぐに強制終了します（`relay.json` が残ります）。

Relay が必要とするもの: Relay 側の `allowed_origins` は、`tauri://localhost` と `http://tauri.localhost` を**常に許可**しています（Go のコード。変更していません）。ページからのリクエストは、この Origin で Relay の CORS を通ります。実 WebView でこれが通ることは**未確認**です（受け入れチェックリスト参照）。

## セキュリティモデル

- **トークン。** Relay のトークンは、Rust の `relay_connection` の戻り値としてページに渡り、`Secret`（印字すると `[redacted]` になる）に包まれます。トークンを開ける場所は、Rust の `Connection::to_json`（アプリ側の `reveal()` は 1 か所。`relay-link` の空チェックにも 1 か所ある）と、`relay-client` の `authHeaders` などに限られ、`src/app/tokenReads.scan.test.ts` が、読み出しの許可リストを固定しています。URL、`localStorage`、`sessionStorage`、IndexedDB、Cookie、console、コマンドライン引数、ログ、エラーメッセージ、DOM、DB のどこにも出しません。ネットワークに出るのは、ループバックの Relay への `Authorization` ヘッダー（と、イベント用 WebSocket のサブプロトコル）だけです。E2E の走査が、テストした画面で 0 件を確かめています。
- **CSP。** 出どころは `apps/desktop/csp.ts` の 1 か所です。`vite preview`（E2E）はヘッダーで、Tauri は `tauri.conf.json` の `app.security.csp` で出します。両者が一致することは `csp.test.ts` が見ます。インラインのスクリプトとスタイル、`eval`、外部のフォント・画像・スクリプトは禁止です。`vite dev` だけ、`'unsafe-inline'` を足した別の CSP です。**実 WebView に CSP が実際に効いているかは未確認**です。

  ```
  default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:;
  connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*;
  base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
  ```

  `connect-src` のポートは、Relay のポートを実行時に見つけるので、ループバックのどれでも通します。`ws://` は、Relay の状態イベントの WebSocket のためです。

- **Tauri の権限（capability）。** ページに許すのは、`core:event:allow-listen` / `allow-unlisten` と、Desktop 自身の 14 個のコマンドだけです（`store_list`、`store_create`、`store_rename`、`store_set_route`、`store_remove`、`store_remove_all`、`store_entries`、`store_append`、`store_finish`、`store_recover_pending`、`store_status`、`relay_connection`、`relay_start`、`relay_quit`）。`fs`、`shell`、`http`、`opener`、`dialog`、`sql` の権限はありません（shell プラグインは Rust 側の sidecar 起動にだけ使い、ページには許可していません）。コマンド名の一覧は `build.rs`・`lib.rs`・capability・テストの 4 か所で一致させ、`capabilities.test.mjs` が見ます。
- **ページは SQL を書けません。** `store_*` コマンドは、操作ごとに決まった引数の JSON を 1 つだけ受け取ります。SQL も、ファイルのパスも、渡す手段がありません。DB のパスは Rust の中で固定です。Rust 側で、文字数・バイト数・個数の上限と、形式（ID、ルート名、タイトルの制御文字・方向制御文字）を**もう一度**検査します（ページを信用しません）。エラーは、6 種類の固定の語（`invalid`、`too_large`、`limit`、`not_found`、`store_full`、`io`）だけがページに戻り、パス・SQL・SQLite のメッセージ・会話の文は戻りません。
- **モデルの出力は信頼しません。** 制御文字、ANSI、bidi の除去と秘密のマスクを通し、**文字としてだけ**描きます（段落、箇条書き、フェンス付きコード、インラインコード）。リンク、画像、HTML、表は描かず、文字のまま出します。ツール呼び出しはありません。Markdown のリンクを開くこともありません。
- **ピアの文字列を出しません。** Relay や上流のエラー本文・ルート名・フォールバック理由は、そのまま画面に出さず、エラーの種類から固定の文を選びます。ルート名と target 名は、形式（`^[A-Za-z0-9._:/@-]{1,80}$`）を通ったものだけを等幅で出します。
- **自動承認はありません。** 4a には承認という概念自体がありません。設定を書き換える経路もありません（Desktop は Relay の設定を読むだけで、ルート一覧だけを使います）。
- **結果不明は再試行しません。** 408・502・504、ネットワーク断、ストリームの途中切断は「結果不明」として、自動では送り直しません（二重に課金されうるため）。401 も、チャットの送信では送り直さず、「つなぎ直してください」と案内します。**停止は、ページ側の待ちを切るだけです。** Relay と上流プロバイダーは処理を続け、課金されうることを、画面に固定の文で出します。
- **テレメトリも自動更新もありません。** ネットワークは、ループバックの Relay だけです。
- **sidecar の起動。** Relay は `env_clear()` のあと、現在の環境変数を**`FRAPTO_RELAY_URL` と `FRAPTO_RELAY_TOKEN` の 2 つを除いてすべて**戻して起動します（拒否リスト方式。許可リストではありません。プロバイダーの鍵、クラウドの認証情報、プロキシ設定などは sidecar に渡ります）。引数は `serve` だけです。許可リストにするかどうかは followups の未解決項目です。

## 会話の保存場所と削除（平文で保存されます）

### どこにあるか

- ファイル: `<アプリのデータディレクトリ>/data/desktop.db`（と、SQLite の `desktop.db-wal`、`desktop.db-shm`）。アプリのデータディレクトリは Tauri の規則で、識別子 `dev.frapto.desktop` がつきます。Linux なら `~/.local/share/dev.frapto.desktop`、macOS なら `~/Library/Application Support/dev.frapto.desktop`、Windows なら `%APPDATA%\dev.frapto.desktop` になるはずです（**Linux 以外の場所は規則から書いたもので、実機では見ていません**）。
- Relay の DB とは別のファイルです。WebView 側の保存（`localStorage` など）には、`{lang, theme}`（言語と配色の設定）以外を置きません。

### 暗号化していません（D12）

**会話の内容（あなたの入力とモデルの応答）は、暗号化されずに、そのまま SQLite のファイルに入ります。** 守りは OS のユーザー権限だけです。

- Unix では、ディレクトリを（**アプリが作ったときだけ**。すでにあるディレクトリの権限は変えません）0700、ファイルを 0600 で作ります（`-wal` と `-shm` も 0600）。**Linux では `cargo test` で確認済み**です。Windows と macOS では未確認で、Windows は、プロファイルのフォルダーの ACL に従います（同じ OS ユーザーだけが読める前提）。
- 同じ OS ユーザーで動く別のプログラム、ディスク全体を読める人、バックアップ（Time Machine、クラウドのバックアップなど）、スワップは、この平文を読めます。必要なら、OS のディスク暗号化（FileVault、BitLocker、LUKS）を使ってください。
- DB に**入れないもの**: Relay のトークン、プロバイダーの鍵。入れるもの: 会話のタイトル（最初の行の先頭 120 文字まで）、入力と応答の全文、経路の刻印（ルート名、target 名、試行回数、フォールバック理由の種類、リクエスト ID）、時刻、状態。
- 会話は、あなたが使うプロバイダーにも送られます（Relay 経由。文脈として、完了した往復を新しい順に最大 48,000 文字）。Relay 自身のログは、ルート・状態・遅延などのメタデータを持ちます。`log_bodies` をオンにした Relay は本文も記録しうるので、Relay の設定を確認してください。これらは Desktop の「削除」では消えません。
- **暗号化は後続の課題**です（キーチェーンでの鍵管理が要ります）。`docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a-followups.md` にあります。

### 削除と保持の操作

自動で消える期限（保持期間）はありません。**あなたが消すまで残ります。** 操作は次の 2 つだけです。

- **会話を 1 つ削除**: 索引の行から（キーボードなら行を選んで Delete）。会話の名前を出した確認ダイアログが出ます。その会話のエントリも一緒に消えます。応答の最中の会話は消せません（先に「切断」してください）。
- **すべて削除**: 索引の「すべて削除」。確認ダイアログが出ます。

中身の消え方: SQLite の `secure_delete` をオンにしているので、消した内容は空き領域にゼロで上書きされます。削除のたびに WAL を切り詰め（`wal_checkpoint(TRUNCATE)`）、「すべて削除」はさらに `VACUUM` でファイルを詰め直します。テスト（`desktop-store`）は、削除のあと、DB・`-wal`・`-shm` のバイト列に消したはずの文が残らないことを確かめています。**ただし、ファイルシステムのジャーナル、SSD の内部、バックアップ、OS のスワップまでは消せません。** 確実に消したいときは、アプリを閉じて `desktop.db*` を削除し、OS の手段で領域を消去してください。

エクスポートの機能はありません（4a-2 以降）。タイトルの変更（名前の変更）はできます。

### 上限

| 項目                      | 上限                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| 入力 1 件                 | 32,000 文字（コードポイント）                                                               |
| 応答 1 件                 | 256 KiB（超えた分は切り捨てて「途中まで」として保存し、「長さの上限」を表示）               |
| タイトル                  | 120 文字                                                                                    |
| 会話の数                  | 1,000                                                                                       |
| 1 会話のエントリ          | 2,000                                                                                       |
| DB 全体                   | 256 MiB（超えたら固定の文で書き込みを断る）                                                 |
| Relay に送る文脈          | 完了した往復だけ、48,000 文字まで（古い往復から落とす。落とした印を画面に出す）             |

### アプリが落ちたとき

応答の最中に終了・クラッシュした会話は、**次に起動したときに `pending` のエントリが「結果不明」に直されます**（完了したように見える状態は残しません）。DB が開けないとき（壊れている、権限がない、など）は、アプリは動いたまま「保存できません」の画面を出し、ファイルには触りません。

## コーディング画面の子プロセス（Phase 4b の Rust 側。画面は実装中）

Rust（Tauri シェル）が、`frapto app-server` を子プロセスとして 1 つだけ起動します。ここに書くのは、Rust 側が**実際にやっていること**と、**やっていないこと**です。

- **環境変数は許可リストです。** 子に渡すのは `PATH`、`HOME`、`XDG_*`、`LANG` / `LC_*`、`TMPDIR` などと `FRAPTO_HOME`、プロキシ変数だけです（`NODE_OPTIONS`、`LD_*`、プロバイダーの鍵などは渡りません）。Rust が `FRAPTO_CHILD_MARK` を足します。
- **トークンについて、正確に。** Relay のトークンは、子の**環境変数にも引数にも IPC にも載せません**。しかし子（CLI）はモデルを呼ぶために `relay.json` を自分で読みます。つまり**子と、子が起動するすべてのコマンドは、そのファイルを読めます**（`FRAPTO_HOME`、なければ `HOME` / `XDG_*` から見つかる場所）。「子にトークンが届かない」とは言えません。CLI は `relay.json` に触れるコマンドの前に確認を求め、シェルのサンドボックスが有効なら隠しディレクトリを隠しますが、サンドボックスが無効なとき（`unavailable` / `off`）にどうなるかは、実機では確かめていません（`docs/desktop-acceptance.md` の 13 章）。
- **プロキシ。** `HTTPS_PROXY` / `HTTP_PROXY` に資格情報（`user:pass@host`）が入っている値は、**子に渡しません**（子と子のコマンドが読めてしまうため）。ログインが要るプロキシは、今は使えません。資格情報のないプロキシは渡ります。
- **作業ディレクトリ。** 子の作業ディレクトリは、CLI の置き場所（同梱のフォルダ）です。Desktop を起動したフォルダでも、利用者のフォルダでもありません（利用者のフォルダは、セッションごとに `cwd` として渡ります）。
- **書き込みの門番（ページが子に書けるもの）。** ページが乗っ取られても、Rust が `trust.grant`、`session.compact`、`full-auto`、選ばれていないフォルダ、JSON-RPC でない行を止めます。メソッドごとに、受け付ける引数の名前が決まっていて、知らない引数は止めます。`session.undo` は、`force: true` と `restoreOutsidePaths`（フォルダの外を書き戻す指定）を**止めます**。`confirmPaths` は、選んだフォルダの中に収まる相対または絶対のパス（`..` なし、シンボリックリンクで外へ出ない）だけです。`session.start` / `session.resume` では、選んだフォルダが今も同じ実体であることを、ディスクで確かめ直します。したがって、**4b の Rust は、上書き（`force`）とフォルダ外の復元を受け付けません**（画面側のボタンが拒否されます。followups 参照）。
- **止め方と時間。** `shutdown` の依頼、stdin を閉じる、SIGTERM、SIGKILL の順です。通常の停止は、待ちが 5 + 5 + 5 + 3 秒、孤児の掃除の猶予が 1.5 秒、最後の出力を読む 2 秒で、**最大 21.5 秒**です。アプリの終了時は、**全体で 12 秒の 1 つの枠**（実行中の停止を待つ時間、掃除、後始末を含む。待ちは 4 + 3 + 2 + 1 + 1 秒）で、Relay の停止と並べて行うので、終了フックは約 12 秒で終わります。枠を使い切ったときは、子を `--parent-pid` の見張りに任せ、`exited: false` と答えます（窓を閉じたあとの動きで、実機では未確認）。
- **孤児の掃除（Linux のみ）。** 子の環境に `FRAPTO_CHILD_MARK=<32 桁>` が入っていて、子が終わった（止めた、自分で終わった、落ちた）あとに、同じ uid で、自分と親以外の、mark が完全一致するプロセスを探して SIGTERM を送ります。**送っただけでは「掃除した」と言いません。** 猶予のあとにもう一度探し、なお残っていれば `incomplete`（残り）と答えます。1 MiB を超える環境を持つプロセスは、mark の有無が分からないので `incomplete` にします。グループには送りません。macOS と Windows は「掃除できない」と答えます。

## 検証済み / 未検証

**検証済み**（実行して確かめたもの。Linux x86_64、Node 22、root、Chromium / jsdom / Node での検証）:

- ページの単体テスト（Vitest、jsdom）と、Playwright の E2E（Chromium、実 `frapto-relay` + 偽の上流）。E2E は、実 Relay に対する CORS（E2E では `allowed_origins` に載せた `http://127.0.0.1:4174` / `http://localhost:4174` から。実際のアプリの Origin `tauri://localhost` ではありません）、SSE のストリーム、504 などの結果不明（5xx / 408 は Relay が転送しないので、ページの手前の差し込みで再現）、停止、Relay の停止と再起動、トークンのローテーションを含みます。
- `desktop-store`（Rust、SQLite）の `cargo test`: 上限、形式、削除の痕跡、ファイルの権限（Unix）、マイグレーション、TS の `MemoryStore` と同じ契約ベクタ。
- Tauri シェルの Rust ロジック（`cargo test -p frapto-desktop`）: `store_*` コマンドの層と、Relay の探し方・起動の判断の純粋な部分（実際の起動は含みません）。シェルは Linux で **コンパイルとリンク**（WebKitGTK）まで。
- 表示: axe、キーボード、強制カラーと 200% / 400% 相当の幅（Chromium のエミュレーション）、表示規則の機械検査。

**未検証**（一度も実行していない、または別物で代用したもの。検証できたとは書きません）:

- **Tauri の実行**（`tauri dev` / `tauri build`、窓、IPC の往復、capability が実行時に効くか、`args` の受け渡し）。E2E の `invoke` は Node の代役です。
- **実 SQLite ファイルでの再起動の回復**（`desktop.db` の中身、0600 の実機確認、`app_data_dir()` の場所）。E2E の保存は `MemoryStore` です。
- **実 WebView（WebKitGTK / WKWebView / WebView2）**での表示、CSP が `tauri.conf.json` から実際に配られて効くこと、実 Origin（`tauri://localhost`）での CORS。
- **実 sidecar の起動と終了**（`env_clear` のあと、`FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN` 以外の環境変数をすべて戻す起動（拒否リスト方式）、SIGTERM と強制終了、Windows の強制終了）。
- **実 IME**（日本語の変換中の Enter。Safari / WKWebView の `keyCode 229` の経路）、**スクリーンリーダー**（VoiceOver / NVDA）、**Windows の高コントラスト**、実ブラウザ / OS のズーム。
- **日本語の文面のネイティブの読み**（用語と語調）、**実プロバイダーでの応答の質**。
- Windows と macOS のすべて（コンパイルも含む）。CI の `desktop-tauri` ジョブが最初のビルドになります（GitHub 上では、まだ一度も動いていません）。

CI（`.github/workflows/desktop.yml` の `desktop-web` / `desktop-e2e` / `desktop-tauri`）は、リポジトリにあるスクリプトに合わせて書いたもので、**GitHub のランナーではまだ実行していません**。緑になっても、シェルが「ビルドできて Rust のテストが通る」ことしか示しません。

## 手動の受け入れ

実機の WebView で人が確かめる項目は、`docs/desktop-acceptance.md` にまとめました（手順と、期待する結果つき）。Relay Desktop の 2b / 2a-2 の古い項目も、そこで一緒に見られます。

## 未署名配布の注意

v0.x の間、Frapto Desktop も署名なしの配布です（Apple Developer ID や Windows のコード署名証明書はありません）。**Desktop 用のリリースの仕組み（インストーラーの作成、チェックサム、公開）は、まだありません**（`release.yml` は Relay 用です）。アプリのアイコンは、Relay Desktop のものをコピーした仮のものです。配るときは、次の案内をリリースページと README に載せてください（OS の画面は版で変わります。**文言は実機で確かめていません**）。

> **Frapto Desktop の開き方（署名なしプレビュー）**
>
> まだコード署名されていないため、初回は OS が警告を出します。先にダウンロードしたファイルの SHA-256 を、リリースページの `SHA256SUMS` と照合してください（macOS / Linux は `shasum -a 256 <ファイル>`、Windows は `Get-FileHash <ファイル>`）。
>
> - **macOS**: `.dmg` を開いてアプリを「アプリケーション」へ移し、一度起動します。「開発元を検証できません」と出たら、システム設定の「プライバシーとセキュリティ」から「このまま開く」を選びます（古い macOS では、Control を押しながらクリックして「開く」）。
> - **Windows**: 「Windows によって PC が保護されました」と出たら「詳細情報」を押し、「実行」を選びます。
> - **Linux**: AppImage は `chmod +x` してから実行します。`.deb` はパッケージマネージャーで入れます。
>
> 会話は、この PC の中に、暗号化されずに保存されます（`docs/desktop.md`）。

## 同梱しているもの（NOTICE）

- フォント: Schibsted Grotesk と Martian Mono（OFL-1.1。Relay Desktop と同じもの。`pnpm check:notice:desktop` が見ます）。
- SQLite: `rusqlite`（MIT）の `bundled` 機能で、SQLite 本体（パブリックドメイン）を `libsqlite3-sys`（MIT）経由でアプリに組み込みます。`NOTICE` に記載しました。Rust の依存の一覧は `apps/desktop/src-tauri/Cargo.lock`（`=` で完全一致のピン止め）です。`check:pins` は npm 用なので、Rust の追加は手で確かめます。

## 既知の限界と、残っている作業

`docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a-followups.md` に、未解決の項目をすべて書きました（レビューで残した軽微な指摘、設計図との違い、フレーク、SIGKILL の限界、4a-2 の機能、会話の暗号化、接続コードの共有化、会話のエクスポート、ほか）。
