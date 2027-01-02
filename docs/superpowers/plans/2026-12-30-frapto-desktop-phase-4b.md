# Frapto Desktop Phase 4b 実装計画: 初心者向けコーディング画面

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 本計画は 4a 計画 (`docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a.md`) と 4a のレビュー記録 (`docs/superpowers/plans/2026-12-29-frapto-desktop-phase-4a-followups.md`) を前提にする。未読のまま着手しない。

**Goal:** 非エンジニアが説明なしでフォルダを選び、小さな変更を頼み、提案された操作を承認し、元に戻せる「コーディング画面」(spec §8.3, §13 Phase 4b) を、Tauri 2 の Desktop に載せる。

**Architecture:** Desktop の Rust 側が CLI (`frapto app-server`, JSON-RPC 2.0 を改行区切りで stdio 上に流す) を子プロセスとして起動し、行の枠組みだけを扱う。TS 側は既存の `@frapto/app-server-client` の `AppServerClient` をそのまま使い、`Transport` を Tauri のコマンドとチャネル越しに実装する。承認 (`approval.request`) は必ず人が押した結果だけを返し、既定は拒否。差分とツール出力は信頼しない文字列として文字でだけ描く。Relay (4a) とは別のプロセス・別の環境変数・別のコマンド群にする。

**Tech Stack:** Tauri 2.13.1 (Rust), React 19, Vite 8.4.4, vitest 5.1.2, Playwright 1.63.0, `@frapto/app-server-client` (ブラウザ安全な本体 entry のみ), `@frapto/app-server-protocol`, `@frapto/agent-core/browser`, rusqlite 0.43.0 (desktop-store)。**npm の新規依存は 0。** Rust の新規クレートは `tauri-plugin-dialog` 1 つ (D6, Rust 側だけで使い、ページには権限を出さない)。

**Spec:** `docs/superpowers/specs/2026-12-18-frapto-design.md` (§7.8 app-server 契約, §8.1 sidecar, §8.3 コーディング画面, §9 セキュリティ, §13 Phase 4b, §14 配布)、`spec/app-server.protocol.md` (protocol v1, `packages/app-server-protocol` から生成)。

---

## 決定事項

| # | 論点 | 決定 | 理由 |
|---|---|---|---|
| D1 | 4b の範囲 | フォルダ選択 → セッション開始/再開 → 送信 → 返答の流れ → ツール提案カード → 承認 → 差分/結果 → 元に戻す。中断 (interrupt)。承認モードは `suggest` と `auto-edit` のみ。**含めない**: 添付 (protocol v1 は `attachments:false`)、`session.compact` の UI、MCP 管理 UI、`trust.grant`、チェックポイント一覧 (protocol に一覧メソッドが無い、フォローアップ)、`full-auto` (D12) | §13 の完了条件は「選ぶ・頼む・承認・元に戻す」。残りは初心者の安全を広げるだけで価値に比べて危険が大きい |
| D2 | CLI をどう起動するか | 新しい Rust モジュール `commands/appserver.rs` が `std::process::Command` で起動する (`tauri-plugin-shell` は使わない)。引数は固定: `<node> <frapto.mjs> app-server --parent-pid <Desktop の pid> --max-sessions 4`。`shell:false` 相当 (シェル経由なし)、`stdin/stdout` パイプ、`stderr` パイプ。Unix は `process_group(0)` (自分のグループ、ただし D4 の通りグループ kill は書かない)、Windows は `CREATE_NO_WINDOW`。起動は「最初にワークスペースを開いた時」、終了は D4 | 4a の Relay は shell プラグインの `.sidecar()` だが、stdin を JSON-RPC に使い、環境変数を許可リストで渡し、行の上限を自前で持つには `Command` の方が素直。引数に固有データ (パス・トークン) を入れない |
| D3 | 環境変数 | **許可リスト**。渡すのは `PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `LANG`, `LC_*`, `TMPDIR`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`, `FRAPTO_HOME`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (大文字小文字を両方) だけ。これに Rust が `FRAPTO_CHILD_MARK=<32桁hex>` を足す。`NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `DYLD_*` は許可リストに無いので常に落ちる (二重に、明示の拒否検査もテストする)。Relay のトークンは引数にも Desktop の環境にも子の環境にも置かず、CLI が自分で `relay.json` (および自分の環境の `FRAPTO_RELAY_TOKEN`) を読む。Desktop 自身が `FRAPTO_RELAY_*` を子に渡すことはしない。**ただし子と子が起動するコマンドは `relay.json` を読める** (R1 I-1: 「子にトークンが届かない」ではなく「環境・引数・IPC に載せない」が正確)。資格情報つきのプロキシ値 (`user:pass@`) は渡さない (R1 M-4) | 4a の Relay 側 `relay_link::inherit_env` は **拒否リスト (`FRAPTO_RELAY_URL`/`FRAPTO_RELAY_TOKEN` の 2 名のみ)** で、子は親の環境をほぼ全部受け取る (4a T20 レビュー I3 で文書を直した)。CLI は作業フォルダのコマンドを走らせるので、そこへ秘密や `NODE_OPTIONS` を渡す余地を許可リストで閉じる。プロキシ変数は会社環境で必要なので許可に含め、値は子のログに出さない |
| D4 | 子プロセスの止め方と孤児 | 止める順: (1) `shutdown` リクエスト (TS から、最大 5 秒) → (2) stdin を閉じる → (3) 5 秒待つ → (4) `SIGTERM` (`libc::kill` を絶対呼び出しで。`PATH` 上の `kill` は呼ばない。4a フォローアップ M12) → (5) 5 秒待つ → (6) `SIGKILL`。Windows は (1)(2)(3) の後 `TerminateProcess`。アプリ終了 (`RunEvent::Exit`) でも同じ手順を同期的に、**全体で 12 秒の 1 つの枠** (実行中の停止を待つ時間・掃除・後始末を含む。Relay の停止とは並行。R1 I-3)。通常の停止の最大は 21.5 秒 (5+5+5+3 + 掃除の猶予 1.5 + 出力 2)。**孤児掃除**: 起動時に `mark` を状態に持ち、(6) で強制終了した後、Linux に限り `/proc/<pid>/environ` の `FRAPTO_CHILD_MARK=<mark>` 完全一致で残りを探し、自分と同じ uid・10 進の pid・自分以外だけに `SIGTERM` を送り、猶予のあとにもう一度探して残りを報告する (送っただけでは「掃除した」と言わない。子が自分で終わったときも行う。R1 I-4) (`@frapto/agent-core/shell/marker` の `sweepOrphans` と同じ規則の Rust 再実装)。macOS/Windows は「掃除できない」と画面に正直に出す。**SIGKILL されると shell の子が残りうる**のは protocol の既知の制限で、**グループ kill 等の軽減策は書かない** (4a フォローアップの指示) | 親が SIGKILL された場合は `--parent-pid` がサーバ側で検知して終わる (protocol)。Desktop 自身が落とされた場合は Desktop 側では何もできない。過剰な軽減策は別のプロセスを巻き込む危険がある |
| D5 | CLI の実行体と配布サイズ | 4b の既定は**バンドルした `frapto.mjs` (約 1.9 MB) を、利用者の Node.js 22.12 以上で動かす**。Node の場所は固定名の探索 (`PATH` 上の `node`/`node.exe` を `which` 相当で見つけ、`node --version` を固定引数で実行して `v22.12` 以上を確認。バージョン確認は 3 秒の timeout、出力 64 バイト上限)。見つからない/古い場合はゲート画面「Node.js が必要です」(リンクは出さず、名前とバージョンだけを書く)。bun 単一バイナリ (`build-cli-binary.mjs`) は app-server では**未検証**かつ bun のライセンス通知が未同梱 (docs/cli.md) のため採用しない。Node ランタイムを同梱する案 (サイズ約 +40 MB) は §14 の 60 MB 目標を確実に超えるのでフォローアップに置く。T22 で実測する: Relay 約 22 MB + Desktop 本体 + `frapto.mjs` 約 1.9 MB。目標 60 MB を超える場合は数字を docs に書く (隠さない) | §14 のリスク表は目標 60 MB と書き、CLI 単一バイナリは継続測定とする。Relay だけで 21〜23 MB なので、ランタイム同梱は 4b の範囲に入らない |
| D6 | TS と Rust の橋 | コマンドは 9 個だけ追加: `appserver_start`, `appserver_write`, `appserver_stop`, `workspace_pick`, `workspace_check`, `node_check`, `workspace_list`, `workspace_touch`, `workspace_forget` (後ろ 3 つは D9 の保存用)。**`appserver_start` は `tauri::ipc::Channel<AppServerEvent>` を受け取り**、Rust が行に分けて `{kind:'line', text}` / `{kind:'invalid'}` / `{kind:'stderr', text}` / `{kind:'close', reason, code?}` を流す (バイト配列の JSON は使わない)。TS の `tauriTransport.ts` が `Transport` を実装する (`write(chunk:Uint8Array):boolean` は `TextDecoder` で 1 行に戻し `appserver_write`)。`tauri-plugin-shell` の権限、`fs`、`dialog`、`http`、`opener`、`sql` は**ページに許可しない** (4a の `capabilities.test.mjs` に禁止リストを足す)。権限ファイルは `build.rs` の `COMMANDS`、`lib.rs` の `generate_handler!`、`permissions/autogenerated/*.toml`、`capabilities/default.json` の 1 対 1 を既存のテストで守る。`tauri-plugin-dialog` は Rust の `DialogExt` だけで使い、`dialog:*` の権限は `default.json` に入れない | 4a の原則 (最小権限、コマンドは固定コード、詳細を IPC に出さない) を保つ。`Channel` の挙動は未検証 (UNVERIFIED) |
| D7 | Rust の書き込み検査 (XSS への多重防御) | `appserver_write` は 1 行を受け、(a) 長さ `MAX_LINE_BYTES_IN` (1,048,576) 以下、(b) 改行を含まない、(c) JSON として解析でき JSON-RPC 2.0 の形、(d) `method` が許可リスト (`initialize`, `shutdown`, `session.start`, `session.resume`, `session.list`, `session.send`, `session.interrupt`, `session.undo`, `session.setApproval`, `session.setRoute`, `session.close`, `config.get`, `trust.get`) か、サーバ要求への**応答** (`result` の `decision`) のどれかを満たす時だけ子の stdin に書く。**`trust.grant` と `session.compact` は拒否**。`session.start/resume/list` と `config.get` の `cwd` は、人がネイティブのフォルダ選択で選んだ (または最近使ったものとして保存済みで、その場で再検査に通った) フォルダの正規化済みパスと**完全一致**する時だけ許す。`session.setApproval` の `mode:'full-auto'` は拒否。エラーは固定コードのみ (`invalid`, `too_large`, `refused`, `not_running`) | ページが乗っ取られても、任意のフォルダでセッションを開く・信頼を与える・全自動にするのは Rust が止める。検査は最小限で、protocol の検証は CLI 側にもある |
| D8 | ワークスペースの選択と信頼 | フォルダは Rust の `workspace_pick` (ネイティブの選択ダイアログ。ページからはパスを渡せない) だけで選ぶ。Rust は正規化 (`canonicalize`) し、`/`、ドライブのルート、ホームそのもの、OS の特別な場所 (`/etc`, `/usr`, `/System`, `C:\Windows` など固定リスト)、Frapto 自身のフォルダ (`FRAPTO_HOME` と既定の設定/データ場所の中) を `refused` にする。CLI 側の `bad_cwd` も同じ方向なのでどちらが先でも同じ文言にする。`workspace_check` は `{ isGit: boolean }` を `std::fs` の `.git` の有無だけで返す (プロセスを起動しない)。git でない場合は固定文「元に戻せるのは Frapto のチェックポイントのみです」を出す (spec §8.3)。CLI の**プロジェクト信頼** (`trust.get`) は「プロジェクトの指示や許可設定を読んでよいか」の別の概念で、Desktop は `trust.get` の結果を平易に表示するだけ。`trust.grant` は呼ばず、Rust も拒否する (D7)。CLI 側で信頼が出ていない場合は「このフォルダの設定ファイルは読まれていません」と言う | 「Desktop が開いてよいフォルダ」(人が選んだ) と「CLI が設定を信頼するか」は別。混ぜると、悪意あるリポジトリの設定が勝手に効く |
| D9 | セッション一覧の保存先 | **正は app-server** (`listSessions({cwd})` は最大 50 件、preview は最大 200 文字。`resumeSession` の `transcript` は最大 100 件・各 4,000 文字)。`desktop.db` には**ワークスペースだけ**を持つ (新テーブル `workspaces`: `path`, `label`, `last_used`, `created_at`。スキーマは `PRAGMA user_version` を 1 → 2 に上げる移行。会話の本文は重複して持たない)。最大 20 件。`workspace_list`/`workspace_touch`/`workspace_forget` は既存の `store_*` と同じ規約の 3 コマンドとして足す (合計、権限ファイルは 1 対 1) | 2 つの保存先で本文が食い違うのを避ける。プレビュー文はモデル/利用者が書いたものなので信頼せず、表示前に `createDisplay` (agent-core/browser) で整える |
| D10 | 承認 UX | 承認カードはツール名から引く**固定の平易な説明** (D14 の表) とリスク段階 (低/中/高。形と語、色だけにしない) を出す。押せるのは「許可」「拒否」「今回のセッションでは毎回許可」(最後は条件付き、D11)。**既定のフォーカスは「拒否」**。Enter キーで「許可」にならない (許可は明示のクリック/Space のみ、ショートカット無し)。`approval.request` の `timeoutMs` 残りを見せる。`approval.cancelled`、中断、切断、アンマウント、UI 例外、`onApprovalRequest` の `signal` abort は**すべて reject**。`onApprovalRequest` の既定実装は reject を返し、**自動承認の経路を作らない** (ミューテーションテストで確認)。同時要求は最大 8 (`MAX_PENDING_SERVER_REQUESTS`)、`sessionId`+`approvalId` で区別し、カードは順に出す。`risk` は Desktop が算出: 基本はツール (`read_file`,`list_dir`,`glob`,`grep` は低、`write_file`,`edit_file` は中、`run_command`,`generate_image`,`generate_video` は高、`mcp__*` は高)、`hazards.length>0` か `nonAscii>0` か `previewIncomplete` か `canRemember:false` なら 1 段階上げる | spec §8.3 の [許可][拒否][常に許可]。protocol: 未応答・遅延・偽造・interrupt・close・切断はすべて reject |
| D11 | 「常に許可」の範囲と保存 | 出すのは `canRemember===true` かつ `previewIncomplete!==true` かつ `hazards` が空かつ `nonAscii===0` かつ Desktop が文字数で切っていない時だけ (「全体を見せられない操作には出さない」 protocol)。押すと**確認ダイアログ**で範囲を言う: 「この 1 つのコマンド (または 1 つのファイル) を、このセッションが終わるまで」。エンジンは正規化した同一コマンド/実パスの完全一致で、**セッションメモリにだけ**持つ (agent-core `permissions/engine.ts` `rememberedCommands`/`rememberedPaths`)。**Desktop はどこにも保存しない** (desktop.db にも localStorage にも)。MCP ツール (`mcp__` 接頭) は `canRemember:false` で出さない。`approve_always` の応答は確認ダイアログの肯定の後だけ | 「常に」という語は誤解を呼ぶので、実際の範囲 (この 1 つ・このセッション) を文で言う。4a の i18n で語を `一度だけ` / `このセッションだけ` とする |
| D12 | `full-auto` | 4b の UI では**出さない**。モード選択は「確認あり (おすすめ)」(`suggest`) と「ファイルの編集は確認なし」(`auto-edit`) の 2 つ。既定は `suggest`。`auto-edit` へ切り替える時はダイアログで何が確認なしになるかを言い、**起動をまたいで記憶しない**。Rust の書き込み検査も `full-auto` を拒否 (D7)。spec の「full-auto は警告ダイアログ」はフォローアップ (UNVERIFIED に記す) | full-auto は最善努力のテキスト方針 (protocol) で、初心者画面に載せる根拠が弱い。後から足すのは簡単、出した後に引っ込めるのは難しい |
| D13 | 差分の表示 | Monaco (spec の記述) は**採用しない** (新規 npm 依存を増やさない、CSP と配布サイズ、`worker`/`eval` 不要を守る)。`summary.diff` は**行ごとの文字**として描く: 先頭の `+`/`-` を、行頭の記号 (`＋`/`－`) **と語** (アクセシブルな名前「追加」「削除」)、色は補助。既定で先頭 80 行、「残り n 行を表示」で `MAX_ACTION_DIFF_CHARS` (200,000) まで (それ以上は「ここまでしか表示できません」)。1 行が長い場合は行内でだけ横スクロール (ページ全体を広げない)。`tool.completed.preview` は最大 500 文字をそのまま文字で。`summary`/`command`/`paths` も同じ。サーバ側で既に墨消し・エスケープされているので**二重にエスケープしない**。表示前に `createDisplay` を通さない (サーバが通し済み。通すと二重処理になる)。React のテキストノードでのみ描画し、`dangerouslySetInnerHTML`・`innerHTML`・`eval`・`href` 生成を使わない | untrusted なツール出力。spec §9: ツール結果はデータ |
| D14 | 平易な言葉 | ツール名 → 説明の**閉じた一覧** (ja/en): `read_file` ファイルを読む, `write_file` ファイルを新しく書く/書き換える, `edit_file` ファイルの一部を書き換える, `list_dir` フォルダの中身を見る, `glob` 名前でファイルを探す, `grep` 文字でファイルを探す, `run_command` コマンドを実行する (何が起きるか予測しにくい), `generate_image`/`generate_video` 画像/動画を作る (料金が発生), その他と `mcp__*` は「外部のツール (信頼できません)」。説明は Desktop 固定文で、モデルが書いた `summary` は**別枠 (「モデルの説明」、オペレータ墨色)** に出し、固定説明の代わりにしない。モード名、中断、元に戻す、結果不明などの語彙を ja/en でキー同数テスト。用語 (セッション、トークン、diff、cwd、sandbox) を本文に出さない | 利用者が「何が起きるか」を判断できる。モデルの説明を本物の説明と取り違えさせない |
| D15 | 元に戻す | ボタン「このやり取りの変更を元に戻す」→ `session.undo` (タイムアウト 60 秒 = `UNDO_REQUEST_TIMEOUT_MS`)。ターン実行中は押せない (`status: 'turn_in_progress'` も文で返す)。結果 `report` を平易に: 戻したファイル (`restored`)、削除したファイル (`removed`)、戻せなかった (`conflicts` の理由 6 種を固定語に)、ワークスペース外 (`outside`、4 状態)、確認が要る (`needsConfirmation`、`.env`/`.git` などの印付き)。**確認は 1 パスずつ** (「全部許可」ボタンを作らない)、`confirmPaths` と `restoreOutsidePaths` は最大 50。`force` は「後から変更されたファイルを上書きする」を**そのファイルごと**に明示した時だけ。`shellRan:true` なら常に「コマンドで起きた変更は元に戻せません」。`truncated:true` なら「一覧は途中までです」。`fullyUndone` の真偽をそのまま言い、偽の時に「完了」と書かない。**チェックポイント一覧は作らない**(protocol に無い) | spec §8.3 の「元に戻す」と、protocol の `undo` の安全側の設計に合わせる |
| D16 | 中断 (stop) と結果不明 | 「止める」= `session.interrupt` (冪等) → `turn.completed` (`stopReason:'aborted'`) を待つ。未応答の承認は reject。プロセスや接続が途中で消えたら (`closed` / `close` イベント) そのターンは**「結果不明」**: ファイルが変わっている可能性、コマンドが走った可能性を文で言い、**完了と表示しない**。`turn.error` は `code` だけで固定文 (`stream_*`, `relay_http`, `relay_network`, `session_log`, `hook_failed`, `internal`) に対応させ、`message` は出さない。`outcomeUnknown:true` は「結果不明」の印。`session.send` は**自動で再試行しない** (429/500/503 でも)。`turn.completed.stopReason` は `complete`/`max_tool_calls`/`budget`/`aborted`/`error` をそれぞれ語にする。`seq` の欠落は `onProtocolError` に来るので、そのセッションは「表示が途切れました」として閉じ、結果不明扱い | 4a の「結果不明の正直さ」(D10) を継続 |
| D17 | 送信の競合 (4a レビュー I-1, I-2) | 4a `useChatSession` の `visit` カウンタと `stillHere()` を**同じ型で**使う (画面離脱・別セッションへの移動後の継続を無効にする)。最後の store/await の後で `stillHere()` を再確認してから `turn.send` する。送信開始で**同期的に**ターン状態を `idle` に戻し、前のターンの終端状態が「現在の答え」として描かれないよう、ライブ状態を `sendId` に結びつける。`pending` のエントリで対応する生きたターンが無いものは「実行中」に見せない (「結果不明」)。`try/finally` で `runTurn` のロックを必ず解放。`forced-colors` では背景色だけで意味を伝えない (枠線と `forced-color-adjust`) | 4a レビューで実際に出た不具合の再発防止 |
| D18 | テストできること | **ここでテスト可能**: (a) Node 上の偽 app-server (`createMemoryTransportPair` + 台本サーバ。T8) に対する実 `AppServerClient` の単体テスト、(b) Playwright の E2E (4a の `e2e/support/shell.ts` と同じ型の Node 製 `invoke`/Channel 代役。偽 app-server を Node の子プロセスまたは同一プロセスの台本で、stdio の行に変換して流す)、(c) Rust の純粋関数 (枠組み・許可リスト・書き込み検査・パス規則) の `cargo test` (Rust が使える環境のみ。この環境で `cargo` が動くかは T2 で確認し、動かない時は「未実行」と書く)、(d) Linux で `@frapto/app-server-client/node` の `spawnAppServer` により実際の `frapto.mjs app-server` を `@frapto/relay-testkit` の偽 Relay に対して動かす結合テスト (CLI の `apps/cli/e2e/appserver.e2e.test.ts` が既に同種。Desktop 側は tsx 等を追加せず、既存の helper の写しにしない)。**UNVERIFIED (実機が要る)**: Rust の実際の起動・パイプ・終了の順序、Tauri `Channel`、ネイティブのフォルダ選択、Node の実探索、プロセスグループ、macOS/Windows での `sweep`、WebView、IME、スクリーンリーダー、配布サイズの実数 | 4a と同じ線引き。実機で動かしていない物を動いたと書かない |

### アプローチの検討

- **A. shell プラグインで CLI を起動** (4a の Relay と同じ): 短いが、stdin に JSON-RPC を流すには `CommandChild.write` 相当が要り、環境変数を許可リストで渡しづらく、権限をページに出す誘惑がある。不採用。
- **B. 自前の `std::process::Command` + Rust が行の枠組みを担当 + TS が `Transport` 実装 (採用)**: 権限の面が小さく、書き込み検査を Rust に置ける。
- **C. Rust が JSON-RPC の意味まで理解する**: 検査は強いが protocol の二重実装になり、変更のたびに壊れる。D7 の最小検査に留める。

### 依存と実施順

```
T1 ─┬─ T2 ── T3 ── T4 ──┬─ T6 ──┐
    ├─ T5 ──────────────┘       │
    └─ T8 (偽サーバ) ── T7 ─────┴─ [レビュー R1]
(T7 は T8 の台本を使うので T8 を先に作ってよい。番号は提出順)
T9 ── T10 ── T11 ── [レビュー R2]
T12 ── T13 ── T14 ── T15 ── T16 ── T17 ── T18 ── T19 ── T20 ── [レビュー R3]
T21 ── T22 ── [レビュー R4]
```

| 区分 | タスク | 目安 |
|---|---|---|
| Rust | T2〜T6 | 各 0.5〜1 日 |
| TS 基盤 | T1, T7〜T11 | 各 0.5 日 |
| UI (批評が要る) | T12〜T19 | 各 1 日 |
| 統合・E2E・仕上げ | T20〜T22 | 各 1 日 |

---

## Design plan

4a の「通話台帳」を、**同じ製品として**コーディング用に延ばす。読み手は、コードを書かない人。主な仕事は「AI が提案した操作を、何が起きるか分かった上で許可する」こと。

### 画面の比喩: 作業伝票 (work ticket)

通話台帳の 1 行が「1 回の通話」だったのに対し、4b の 1 行は「1 件の作業」。台帳の左の余白 (margin column) に**作業の状態の紐 (cord)**、本文にその作業の中身。承認は、台帳の行の途中に**切り取り線の付いた伝票 (slip)** として差し込まれる。「許可」は伝票に判を押す動作、「拒否」は伝票を返す動作。

**記憶に残る 1 つの要素は「伝票の切り取り線 (perforation)」**: 承認待ちの伝票は上辺が点線で、許可を押す (= 切り離す) と点線の所で本体の台帳に閉じ、拒否を押すと伝票は台帳の横に「返却」として残る。動きはこの 1 箇所だけ (`prefers-reduced-motion` では即時)。他は静か。

### トークン (4a の `apps/desktop/src/ui/tokens.css` を再利用。新しい名前だけ足す)

| 名前 | ライト | ダーク | 用途 |
|---|---|---|---|
| `--logsheet` (既存) | #F3F4EE | #171C1E | 地 |
| `--bakelite` (既存) | #1D2326 | #E3E8E5 | 本文 |
| `--ruling` (既存) | #B7C2BC | #38433F | 罫線・伝票の切り取り線 |
| `--brass` (既存) | #A67E37 | #C29A4F | 強調 (フォーカス輪・進行中) |
| `--operator` (既存) | #5B4B8A | #B7ABE3 | **モデルが書いた文字だけ** (モデルの説明、返答本文) |
| `--lamp-ok` / `--lamp-bad` (既存) | #2E956B / #B6422D | #4BA882 / #D48172 | 許可された/拒否・失敗 (形と語が必ず付く) |
| `--slip` (新) | #ECEADD | #20272A | 伝票の紙。地とは明度が少し違うだけで、影は付けない |
| `--patch-add` / `--patch-del` (新) | #2E956B / #B6422D の地への 12% 混色 (`color-mix`) | 同 | 差分の行の帯。記号と語が本体の意味で、色は補助 |

書体: 4a と同じ Schibsted Grotesk (本文) と Martian Mono (コマンド、パス、差分の行)。**等幅は「コード/パス/コマンドそのもの」の時だけ** (小さなラベルには使わない)。日本語は既存の `--measure-ja` (行の長さ) を使う。角丸は 3px 以下、影・グラデーション・吹き出し・アバター無し。

### レイアウト

1280px: 3 列。左 = 作業場所 (フォルダ) と過去のセッション、中 = 台帳 (1 本の左揃えの列)、右 = 変更の一覧 (このやり取りで触ったファイルと差分)。900px 未満は右列が台帳の下に回り、左列は上の帯に畳む。

```
1280px
+-----------------+-----------------------------------------+------------------+
| 作業場所        | [紐] 依頼    「README の誤字を直して」    | 変更したファイル |
| ~/proj/blog     |                                         |  README.md  1    |
|   変更          | [紐] 作業 1  ファイルの一部を書き換える  |                  |
| 過去のセッション|      README.md                          | --- 差分 ---     |
|  ・誤字の修正   |      ┌┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┐         | －Teh            |
|  ・テスト追加   |      ┆ 許可してよいですか  リスク 低  ┆         | ＋The            |
|                 |      ┆ [拒否]  [許可]   あと 9:42      ┆         |                  |
| モード          |      └───────────────────────────────┘         | 元に戻す         |
| 確認あり ▾      | [紐] 返答 (オペレータ墨色)               |                  |
+-----------------+-----------------------------------------+------------------+
900px: 上に帯 (作業場所・モード) / 台帳 / 下に「変更したファイル」
```

### 原則

1. 台帳は 1 本の列。作業ごとに状態の紐が左にあり、形 (実線・流れる・切れた・不明) と**語が必ず**付く (4a の `Cord` をそのまま使い、状態に `approving`, `rejected`, `unknown` を足す)。
2. **許可は重い動作、拒否は軽い動作**。並びは左に「拒否」(既定フォーカス)、右に「許可」。色で許可を目立たせない (許可はブラスの縁取り、拒否は塗り)。
3. モデルの言葉だけがオペレータ墨色。固定説明とリスク段階は本文色。
4. 差分は「行の帯」。色は補助、記号と語 (`追加`/`削除`) が主。
5. 空状態は次の一手を言う (フォルダ未選択なら「フォルダを選ぶ」ボタン 1 つ)。

### 既定の型との照合 (3 回)

1. **初回案: チャット UI + サイドに Monaco の差分 + 「Allow / Deny」モーダル**: 他の AI ツールと見分けが付かない (吹き出し、IDE 風の暗い 2 分割、モーダル)。→ モーダルをやめ、台帳に**差し込む伝票**にした。理由: 承認は会話の流れの中の出来事で、画面を止めるほどの操作ではなく、止めるべきなのは「許可」の瞬間だけだから。
2. **2 回目: 伝票に色付きの「危険」バッジ**: SaaS の警告バナーと同じ。→ リスクは**語 (低/中/高) と記号の形 (丸・三角・四角)**にし、色は補助。4a の「紐は形+語」と同じ規則。
3. **3 回目: 右列を「ファイルツリー」にする案**: IDE の定番。→ 非エンジニアには不要なので、「このやり取りで触ったファイルだけ」の一覧にした。

### 機械的に確かめること (T22 のプローブ)

影・グラデーション無し、角丸 ≤ 6px、オペレータ墨色はモデルの文字にだけ、承認ボタンの順序と既定フォーカスが「拒否」、リスクに必ず語と形、`forced-colors` で紐・帯が見える、`prefers-reduced-motion` で動きなし、400% ズームと 900px での横スクロールなし。

---

## Global Constraints

- 4a の Global Constraints を全て引き継ぐ: SPDX ヘッダ (`// SPDX-License-Identifier: Apache-2.0`) を新規ファイルに付ける、依存は固定版 (`check-pins`)、**npm の新規依存 0**、`relay/` と `spec/` は**変更しない** (`git diff --stat 8313449 HEAD -- relay/ spec/` が空のまま)。`.superpowers/` は `git add` しない。
- **秘密**: Relay のトークンは URL・ログ・argv・DOM・IPC の引数/戻り値・Channel のイベントに**載せない**。Desktop は CLI にトークンを環境・引数で渡さない (D3)。子は `relay.json` を自分で読めるので、子とそのコマンドからファイルは読める (R1 I-1、docs/desktop.md)。エラーは固定コードのみで、子の stderr は `sanitizeStderr` 相当で整えた上でも**画面に出さず**、ログにも出さない (診断の「子が標準エラーに書いた」という事実だけを出す)。
- **信頼しない入力**: ツール出力、モデルの文字、セッションの preview、警告 (`session.warning`、CLI の言語の文) は全て文字としてのみ描く。警告の意味は GUI が解釈せず (解釈するのは `trust`)、固定の一般文に置き換える。シェル文字列を信頼しない値から組み立てない (引数は配列、`shell:false` 相当)。
- **timeout と上限**: 行 `MAX_LINE_BYTES_IN` 1,048,576 / `MAX_LINE_BYTES_OUT` 4,194,304、`MAX_SEND_TEXT_BYTES` 524,288 (TS 側で送信前に検査)、`MAX_ACTION_DIFF_CHARS` 200,000、preview 500、要求 30 秒 (`DEFAULT_REQUEST_TIMEOUT_MS`)、undo 60 秒、承認 600 秒 (既定)、`maxBufferedEvents` 10,000、`maxBufferedBytes` 16 MiB、Node 確認 3 秒。
- **自動承認禁止**: `onApprovalRequest` の全経路で、人の明示の操作以外は `reject`。
- **プロセス**: 子は 1 つ (`--max-sessions 4`)、アプリ終了で必ず止める (D4)。SIGKILL の制限に対する軽減策は書かない。
- **言語**: UI は ja/en (4a の i18n、キー同数テスト)。初心者向けの平易な語 (D14)。絵文字なし。
- **権限**: `capabilities/default.json` に足すのは `allow-appserver-*`、`allow-workspace-*` のみ。`shell`/`fs`/`dialog`/`http`/`opener`/`sql` をページに出さない。
- **CSP**: `csp.ts` と `tauri.conf.json` を変えない (`worker-src`・`eval` を足さない)。
- **ブラウザ安全**: WebView のバンドルは `@frapto/app-server-client` の**本体 entry だけ**を読み、`/node` entry と `node:*` を含めない。ESLint の `no-restricted-imports` と `check-dist` で検査する。

## 標準検証ルーチン V

各タスクの最後に実行し、全て 0 で終わること。

```
cd /home/user/frapto && pnpm -F frapto-desktop typecheck && pnpm -F frapto-desktop lint \
 && pnpm -F frapto-desktop test && pnpm -F frapto-desktop build && pnpm -F frapto-desktop check-dist \
 && node apps/desktop/src-tauri/capabilities.test.mjs && pnpm check:pins \
 && git diff --stat 8313449 HEAD -- relay/ spec/   # 出力が空
```

Rust を触ったタスクは加えて `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --workspace`。`cargo` が無い/取得に失敗する環境では実行できなかったと**そのまま書き**、緑と書かない。UI タスクは更に「共通 UI 手順」。

**ミューテーション確認**: 各タスクで安全に関わる 1 行 (例: 拒否既定、許可リスト、上限、`stillHere`) を壊して、対応するテストが赤になることを確かめ、戻す。生き残った変異は記録して理由を書く (4a の C3 は生き残ったまま。同じ扱いにしない)。

## 共通 UI 手順 (UI タスク)

1. `e2e/support/shoot.ts` でライト/ダーク × 1280/900 を撮る。
2. **批評** (3 行以上): 「見つけたこと / 直したこと / 残したこと」。既定の型 (チャット UI、モーダル、IDE 風、カード並べ) に寄っていないかを必ず見る。
3. `audit.ts` (axe) を通す。違反 0。
4. 2〜3 を収束するまで繰り返し、最後の批評を commit メッセージの本文に入れる。

## Review Focus

| # | 入力/失敗 | 期待 | 確かめるタスク |
|---|---|---|---|
| 1 | 承認要求に UI が応答できない (例外、アンマウント、`signal` abort) | reject。決して approve しない | T10, T16, T21 |
| 2 | 敵対的なツール出力 (HTML、制御文字、BiDi、巨大な 1 行、`javascript:`) | 文字だけで描く、横に溢れない、二重エスケープなし | T17, T21 |
| 3 | 子プロセスが途中で落ちる/パイプが閉じる | 「結果不明」、完了と書かない、承認は reject、再試行しない | T9, T21 |
| 4 | 巨大な行 (4 MiB 超)、不正 UTF-8、改行を含む書き込み | Rust が拒否/`invalid`、アプリは落ちない | T2, T3, T7 |
| 5 | ページからの `trust.grant`、任意の `cwd`、`full-auto` | Rust が拒否 | T3, T6 |
| 6 | 選んだフォルダが `/`、ホーム、Frapto 自身、存在しない | `refused`、理由を平易に | T3, T13 |
| 7 | Node が無い/古い/`--version` が応答しない | ゲート画面。起動を試みない | T6, T13 |
| 8 | 元に戻すの競合 (後から編集、`.env`、ワークスペース外、`shellRan`) | 1 パスずつ確認、`force` は個別、語を偽らない | T18 |
| 9 | 送信中に別セッション/画面へ移動 (stale turn) | 前のターンの継続が効かない、前の答えが現在の答えに見えない | T9, T19, T20 |
| 10 | 承認が 9 件以上同時、同じ `approvalId` の重複、`approval.cancelled` 後のクリック | 上限内で順番、重複は無視、押しても何も起きない | T10 |
| 11 | 環境に `NODE_OPTIONS`/`LD_PRELOAD`/`FRAPTO_RELAY_TOKEN` | 子に渡らない | T3, T4 |
| 12 | 強制終了後の孤児 | Linux は mark で掃除、他 OS は「掃除できません」と言う | T4 |
| 13 | `tool.output.delta` (protocol v1 では送られない予約) や未知の通知 | 無視し、落ちない。`capabilities.toolOutputDelta` は偽のまま | T8, T9 |
| 14 | 強制表示色・400% ズーム・キーボードのみ | 承認と元に戻すが操作可能、状態が形と語で分かる | T22 |

---

## ファイル構成

```
apps/desktop/src-tauri/
  Cargo.toml                              変更 (tauri-plugin-dialog を固定版で追加, libc)
  build.rs                                変更 (COMMANDS 追加)
  capabilities/default.json               変更
  capabilities.test.mjs                   変更 (禁止リスト追加)
  permissions/autogenerated/*.toml        追加
  src/lib.rs                              変更 (ハンドラ登録, Exit フック)
  src/commands/appserver.rs               追加 (起動・ホスト・停止)
  src/commands/appserver_frame.rs         追加 (行の枠組み, 純粋)
  src/commands/appserver_guard.rs         追加 (許可リスト・書き込み検査, 純粋)
  src/commands/appserver_env.rs           追加 (環境変数の許可リスト, 純粋)
  src/commands/appserver_sweep.rs         追加 (Linux の孤児掃除)
  src/commands/workspace.rs               追加 (選択・検査・Node 確認)
  desktop-store/src/{schema,workspaces}.rs 変更/追加
apps/desktop/src/
  coding/{transport,tauriTransport,appserver,session,reducer,risk,explain,errors,undoModel}.ts
  coding/approval/{controller,rules}.ts
  features/coding/{CodingScreen,WorkspaceGate,SessionIndex,Ledger,ToolEntry,Slip,DiffView,ChangeRail,UndoPanel,Composer,ModePicker}.tsx
  ui/{Slip,Patch,Risk}.tsx  (+ Cord の状態追加)
  i18n/{ja,en}/coding.ts
apps/desktop/e2e/support/{appserverStub,fakeServer}.ts  追加
apps/desktop/e2e/coding/*.spec.ts
```

---

## Tasks

### Task 1: 依存境界・バンドル検査の強化

**UI タスク: いいえ**

**Files:** Modify `apps/desktop/package.json` (workspace 依存 `@frapto/app-server-client`, `@frapto/app-server-protocol` を `workspace:*`)、`apps/desktop/eslint.config.*`、`apps/desktop/scripts/check-dist.mjs`、`apps/desktop/src/coding/boundary.test.ts`。

**Interfaces:** Produces: ESLint 規則 (WebView のコードは `@frapto/app-server-client/node`、`node:*`、`@frapto/agent-core/shell/*` を import できない)、`check-dist` の追加検査。

- [ ] **Step 0:** 4a 計画 T1〜T3 と `.superpowers/sdd/2026-12-29-frapto-desktop-phase-4a/task-1-9-review.md` の check-dist 指摘 (I1/I2) を読む。`packages/app-server-client/src/index.ts` と `node.ts` の先頭コメントで、本体 entry が Node 非依存であることを確認する。
- [ ] **Step 1 (失敗するテスト):** `boundary.test.ts` に、(a) `apps/desktop/src` 配下の全 `.ts/.tsx` が `@frapto/app-server-client/node` を import しない、(b) `node:` で始まる import がない (テスト・e2e・scripts を除く)、(c) `check-dist` が `__vite-browser-external`、`externalized for browser compatibility`、`Buffer`/`process.` の広いパターンを含むバンドルを**失敗にする** (固定の不正バンドル片を与える)、を書く。
- [ ] **Step 2:** 失敗を確認 (`pnpm -F frapto-desktop test boundary`)。
- [ ] **Step 3:** 依存を足し、`pnpm install --frozen-lockfile` ではなく lockfile を更新 (`pnpm install`、新規外部パッケージなしを `check:pins` と差分で確認)。ESLint `no-restricted-imports` と `check-dist` の検査を実装。検査が実際の依存グラフを import する (`apps/desktop/src/coding/appserver.ts` のスタブ entry を dist に載せてから検査) ようにする (4a レビューの「プローブが実グラフを import」)。
- [ ] **Step 4:** V を通す。ミューテーション: ESLint の禁止を外してテストが赤になる。
- [ ] **Step 5:** commit `desktop: keep the app-server client browser-safe (phase 4b task 1)`。

**受け入れ:** 禁止 import がテストと lint で落ちる。`pnpm-lock.yaml` に外部の新規パッケージが増えていない。

### Task 2: Rust: 行の枠組み (純粋関数)

**UI タスク: いいえ**

**Files:** Create `apps/desktop/src-tauri/src/commands/appserver_frame.rs`、Modify `commands/mod.rs`。

**Interfaces:** Produces: `LineFramer::new(max: usize)`、`push(&mut self, bytes: &[u8]) -> Vec<FrameEvent>`、`FrameEvent::{Line(String), Invalid(InvalidReason), Overflow}`、`InvalidReason::{Utf8, Empty}`。定数 `MAX_LINE_BYTES_OUT = 4_194_304`。

- [ ] **Step 0:** `spec/app-server.protocol.md` のフレーミング節 (改行区切り、`\r\n` の扱い、上限) を読み、`cargo --version` が使えるか確認する。使えない場合は、以降の Rust タスクの「実行」を「この環境では未実行」と記録する方針を決める。
- [ ] **Step 1 (失敗するテスト):** (a) 1 回の `push` に複数行、(b) 1 行が複数の `push` に分割、(c) 不正 UTF-8 の行は `Invalid(Utf8)` で次の行は正常、(d) 上限ちょうどは通り、+1 は `Overflow` (その行の残りを改行まで捨て、次の行から復帰)、(e) 空行は無視、(f) `\r\n`、(g) マルチバイト文字の途中で分割された `push`。
- [ ] **Step 2:** `cargo test appserver_frame` が失敗。
- [ ] **Step 3:** 実装。内部バッファは上限+1 を超えない。
- [ ] **Step 4:** 通す + V (Rust 含む)。ミューテーション: 上限の `>` を `>=` に変える → (d) が赤。
- [ ] **Step 5:** commit。

**受け入れ:** 4 MiB 超の 1 行でメモリが上限を超えない (テストで内部の最大長を検査)。

### Task 3: Rust: 環境の許可リスト、書き込み検査、フォルダ規則

**UI タスク: いいえ**

**Files:** Create `commands/appserver_env.rs`、`commands/appserver_guard.rs`、`commands/workspace_rules.rs`。

**Interfaces:** Produces: `build_env(vars: impl Iterator<Item=(String,String)>, mark: &str) -> Vec<(OsString,OsString)>`、`check_write(line: &str, ctx: &GuardCtx) -> Result<(), GuardError>`（`GuardCtx { allowed_cwds: Vec<PathBuf> }`、`GuardError::{Invalid, TooLarge, Refused}`）、`check_workspace(path: &Path, env: &WorkspaceEnv) -> Result<PathBuf, WorkspaceError>`（`Refused(Reason)`, `NotFound`, `NotDir`）。

- [ ] **Step 0:** D3, D7, D8 を読み直す。4a `relay_link::inherit_env` (拒否リスト) と**比較して、許可リストである理由**を `appserver_env.rs` の冒頭コメントに 3 行で書く。
- [ ] **Step 1 (失敗するテスト):** 環境: `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `FRAPTO_RELAY_TOKEN`, `FRAPTO_RELAY_URL`, 任意名 `SECRET_X` が**出ない**、`PATH`, `HOME`, `LANG`, `LC_ALL`, `HTTPS_PROXY`, `FRAPTO_HOME` が出る、`FRAPTO_CHILD_MARK` が 32 桁 hex で 1 回だけ、不正な mark は panic でなく `Err`。書き込み: 許可メソッド各種 OK、`trust.grant`/`session.compact`/未知メソッド拒否、`session.setApproval` の `full-auto` 拒否、`session.start` の `cwd` が許可済みと**完全一致**でない (末尾 `/`、`..`、シンボリックの別名、大文字小文字違い) と拒否、行に `\n` が含まれる/上限超過/JSON でない/配列のバッチは拒否、サーバ要求への応答 (`result.decision` ∈ {approve, reject, approve_always}) は OK で他の値は拒否。フォルダ: `/`、ホーム、`/etc`、`FRAPTO_HOME` 配下、存在しない、ファイル、シンボリックリンクで `/etc` を指すものを拒否、通常のフォルダは正規化パスを返す。
- [ ] **Step 2:** 失敗を確認。
- [ ] **Step 3:** 実装。`serde_json` は既存依存のみ (Cargo.lock に無いクレートを足さない)。
- [ ] **Step 4:** 通す + V。ミューテーション: 許可リストに `NODE_OPTIONS` を足す、`cwd` 比較を `starts_with` にする → どちらも赤。
- [ ] **Step 5:** commit。

**受け入れ:** Review Focus 4, 5, 6, 11 の Rust 側。

### Task 4: Rust: 子プロセスのホスト (起動・停止・孤児掃除)

**UI タスク: いいえ**

**Files:** Create `commands/appserver.rs`、`commands/appserver_sweep.rs`、Modify `Cargo.toml` (`libc` を既存の 0.2.192 に固定で追加。lockfile に既にある版)。

**Interfaces:** Consumes: T2, T3。Produces: `trait Spawner { fn spawn(&self, spec: &ChildSpec) -> io::Result<Box<dyn ChildIo>> }`（本物と偽物の 2 実装、偽物でテスト）、`AppServerHost::{start, write_line, stop, on_exit}`、停止の段階 `StopPhase::{Shutdown, CloseStdin, Term, Kill}`、`sweep(mark: &str, proc_root: &Path, self_pid: u32, uid: u32) -> SweepReport`（Linux 以外は `Unsupported`）。

- [ ] **Step 0:** `packages/agent-core/src/shell/marker.ts` の `sweepOrphans` の規則 (10 進 pid、自分以外、同 uid、`environ` 完全一致) を読み、Rust で同じ規則にする。`apps/desktop/src-tauri/src/commands/relay.rs` の停止と `lib.rs` の `RunEvent::Exit` を読み、同じ型で書く。
- [ ] **Step 1 (失敗するテスト)** (偽 `Spawner` と偽の時計): (a) 起動は 1 度だけ (2 度目は `already_running`)、(b) 子の stdout の行が T2 の枠組みを通り `Line` として届く、巨大行は `Overflow` を通知し接続は生きる、(c) 子の終了 (code あり/シグナル) が `close{reason:'exit', code}` に、(d) 停止は `Shutdown → CloseStdin → Term → Kill` を**この順**、各段階の待ち時間を偽の時計で進めて検証し、子が途中で終われば後続を行わない、(e) `Exit` フックの同期停止は上限 12 秒で諦める、(f) 子の stderr は最大 64 KiB を保持し、外へは**バイト数だけ**出す (本文を出さない)、(g) 掃除: 偽の `/proc` ツリーで、mark 一致 + 同 uid + 自分以外だけを選ぶ、他 uid・mark 部分一致・pid が 10 進でないものは選ばない。(h) 環境は T3 の `build_env` の結果だけが `ChildSpec` に入る (トークンが引数に入らない)。
- [ ] **Step 2:** 失敗を確認。
- [ ] **Step 3:** 実装。`libc::kill(pid, SIGTERM)` を使い `Command::new("kill")` を使わない。Windows は `cfg(windows)` で `TerminateProcess` 相当 (UNVERIFIED と明記)。
- [ ] **Step 4:** 通す + V。ミューテーション: 段階の順を入れ替える、掃除の uid 比較を外す → 赤。
- [ ] **Step 5:** commit。

**受け入れ:** 実プロセスを使うテストは 1 つだけ (Linux, `sleep` を子にした結合。`cargo` が動く環境のみ)。実 `frapto` での起動は UNVERIFIED。

### Task 5: desktop-store: ワークスペース表 (移行 v2) と TS 型

**UI タスク: いいえ**

**Files:** Modify `apps/desktop/src-tauri/desktop-store/src/{schema.rs,lib.rs,caps.rs}`、Create `desktop-store/src/workspaces.rs`、`apps/desktop/src/store/workspaceTypes.ts`、`src/store/memoryWorkspaces.ts`、`src/store/vectors/workspace-vectors.json`。

**Interfaces:** Produces: TS `WorkspaceStore { list(): Promise<Workspace[]>; touch(path: string, now: number): Promise<Workspace>; forget(path: string): Promise<void> }`（`Workspace { path; label; lastUsed; createdAt }`、最大 20 件、`path` ≤ `MAX_CWD_CHARS` 1,024、`label` はパス末尾から Rust が導出。ページからは渡せない)。Rust `Store::workspaces_*`。`PRAGMA user_version` 1 → 2。

- [ ] **Step 0:** `desktop-store/src/schema.rs` の移行の書き方 (user_version、`IF NOT EXISTS`) と `vectors/store-vectors.json` の使い方 (TS と Rust が同じ JSON を通す) を読む。
- [ ] **Step 1 (失敗するテスト):** 共通ベクター: touch で新規/更新、21 件目は最古を落とす (または `limit`)、forget の冪等、`path` 長の超過は `too_large`、制御文字を含む path は `invalid`、v1 の DB を開くと v2 へ移行しデータが残る、**v3 (未来の版) は開けず `io`** (4a と同じ)。TS の `MemoryWorkspaces` と Rust が同じベクターで通る。
- [ ] **Step 2〜4:** 失敗 → 実装 → V (Rust 含む)。ミューテーション: 上限を外す、移行を飛ばす → 赤。
- [ ] **Step 5:** commit。

**受け入れ:** 会話ストア (v1) のデータが移行後も残る。Rust 側の実行はこの環境で `cargo` が使えればその結果、無ければ「未実行」。

### Task 6: Rust コマンド、権限、Node 確認、フォルダ選択

**UI タスク: いいえ**

**Files:** Create `commands/workspace.rs`、Modify `commands/mod.rs`、`lib.rs`、`build.rs`、`capabilities/default.json`、`capabilities.test.mjs`、`Cargo.toml` (`tauri-plugin-dialog` を固定版で。Cargo.lock の更新は最小)、`tauri.conf.json` (`bundle.resources` に `frapto.mjs` のみ。`externalBin` は変更しない)、`apps/desktop/scripts/prepare-sidecar.mjs` (CLI バンドルを `resources/` に置く。既存の Relay 用処理と混ぜず別関数)、`.github/workflows/desktop.yml` (CLI をビルドしてから)。

**Interfaces:** Consumes: T2〜T5。Produces (コマンド名は `build.rs` の `COMMANDS` と 1 対 1): `appserver_start(on_event: Channel<AppServerEvent>) -> Result<(), CmdError>`、`appserver_write(line: String)`、`appserver_stop()`、`workspace_pick() -> Result<Option<WorkspaceInfo>, CmdError>`、`workspace_check(path) -> { is_git: bool }`（`path` は選択済みの一覧にあるものだけ）、`node_check() -> { ok: bool, major?: u32 }`、`workspace_list/touch/forget`。`CmdError` は `{ code }` のみ (`not_found`, `refused`, `invalid`, `too_large`, `not_running`, `already_running`, `io`)。

- [ ] **Step 0:** 4a `capabilities.test.mjs` が `build.rs` / `lib.rs` / `permissions/*.toml` / `default.json` の 1 対 1 を検査している箇所を読み、同じ検査に新コマンドが入ることを確認する。
- [ ] **Step 1 (失敗するテスト):** `capabilities.test.mjs`: 新コマンド 9 個が 4 箇所に揃う、`default.json` に `shell:`、`dialog:`、`fs:`、`http:`、`opener:`、`sql:` で始まる権限が無い、`allow-appserver-start` 等のみ。Rust: `node_check` の版の解析 (`v22.12.0`, `v22.11.9`, `v24.0.0`, 出力が 64 バイト超、`v22`, 空、制御文字) の純粋関数テスト。`workspace_check` が選択済みでないパスを `refused`。
- [ ] **Step 2:** 失敗を確認。
- [ ] **Step 3:** 実装。`workspace_pick` は `DialogExt::blocking_pick_folder` (API 形は UNVERIFIED。失敗したら `io`)。起動の `ChildSpec` は `node` の絶対パス (`node_check` が見つけたもの) + `frapto.mjs` のリソースパス + 固定引数 (D2)。
- [ ] **Step 4:** V (Rust 含む)。ミューテーション: `default.json` に `dialog:default` を足す → テストが赤。
- [ ] **Step 5:** commit。

**受け入れ:** 権限テスト緑。Tauri の実ビルド/実行は UNVERIFIED (この環境では未実施)。

### Task 7: TS: `tauriTransport` と invoke 代役

**UI タスク: いいえ**

**Files:** Create `apps/desktop/src/coding/{tauriTransport.ts,appserver.ts,errors.ts}`、`tauriTransport.test.ts`、Modify `apps/desktop/e2e/support/shell.ts` (`appserver_*`、`workspace_*`、`node_check` の代役)。

**Interfaces:** Consumes: `Transport` (`write(chunk:Uint8Array):boolean`, `onData`, `onClose`, `onDrain`, `close`) は `@frapto/app-server-client`。Produces: `createTauriTransport(deps: { invoke, Channel }): Promise<Transport>`、`connectAppServer(deps, opts): Promise<AppServerClient>` (`AppServerClient.connect(transport, { clientInfo, onApprovalRequest, ... })`)、`CodingError` (固定コード: `node_missing`, `start_failed`, `closed`, `refused`, `unavailable`)。

- [ ] **Step 0:** `packages/app-server-client/src/transport.ts` の契約 (`write` の戻り値の意味、`onClose` 情報) を読む。4a `tauriStore.ts` の invoke の扱い (エラーを固定コードへ) を読む。
- [ ] **Step 1 (失敗するテスト):** (a) `Line` イベントが `onData` に UTF-8 バイト + 改行で届く、(b) `invalid`/`stderr` イベントは `onData` に出ない (stderr の中身は捨て、件数だけ記録)、(c) `close` イベントが `onClose({reason, code})` に、(d) `write` は 1 行に `TextDecoder` で戻して `appserver_write`、**改行を含む/上限超過は invoke せず false** を返す、(e) `appserver_write` の失敗は固定コードのみで、元のエラー文を保持しない (プロパティを全列挙して検査)、(f) `close()` は `appserver_stop` を 1 度だけ呼ぶ、(g) `connectAppServer` は `onApprovalRequest` が**必須**で、渡さないと型エラー、(h) 実 `AppServerClient` が偽 Transport 経由で `initialize` を終える (`FakeClock` は `packages/app-server-client/src/testkit.ts` のテスト専用 helper で、外部に出ていない。ここでは実時計の短い timeout を使うか、台本サーバ (T8) を使う)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: `write` の改行検査を外す → (d) が赤。
- [ ] **Step 5:** commit。

**受け入れ:** `apps/desktop/src` に `node:` import なし (T1 の検査が緑のまま)。

### [レビュー R1: T1〜T7 の敵対的レビュー]

独立した reviewer が次を行う: (1) 環境の許可リスト: `printenv` 相当の子プロセス (偽) に何が渡るか、(2) 書き込み検査のバイパス (JSON の重複キー、Unicode の `method`、巨大数、`cwd` のシンボリックリンク/`..`/大文字小文字/Windows の `\\?\` 形)、(3) 停止の順序と「Exit フックが固まる」ケース、(4) 孤児掃除が他人のプロセスを撃たないか、(5) `capabilities` の 1 対 1、(6) ミューテーションを 5 つ以上自分で選んで実行し、生き残りを列挙、(7) ドキュメントの主張が実装を超えていないか (「最小の環境」等)。指摘は `.superpowers/sdd/2026-12-30-frapto-desktop-phase-4b/task-1-7-review.md` に書き (commit しない)、**重大/重要は次へ進む前に直す**。

### Task 8: 偽 app-server (Node) と台本

**UI タスク: いいえ**

**Files:** Create `apps/desktop/src/coding/testkit/{fakeServer.ts,script.ts}`、`apps/desktop/e2e/support/appserverStub.ts`、`apps/desktop/src/coding/testkit/fakeServer.test.ts`。

**Interfaces:** Produces: `createFakeServer(script: ServerScript): { transport: Transport; calls: Frame[]; pushNotification(...); requestApproval(params): Promise<ApprovalDecision> }`。`ServerScript` は方法ごとに応答を台本化 (`initialize`, `session.start`, `session.list`, `session.send` → 通知列, `session.undo` → report)。応答は**わざと不正な形も出せる** (クライアント側の検証を確かめるため)。Node の子プロセス版 `spawnFakeServerProcess(script)` は E2E 用に stdin/stdout の行を喋る (`appserverStub.ts` が `invoke`/Channel の代役に繋ぐ)。

- [ ] **Step 0:** `packages/app-server-client/src/memory.ts` の `createMemoryTransportPair` と `packages/app-server-client/src/testkit.ts` を読み、同じ型で書く。`spec/app-server.protocol.md` の `initialize` 応答 (`capabilities` に `toolOutputDelta:false`, `attachments:false`)、`session.start` 応答、通知の `seq` 規則を、台本の既定値と**逐語で**そろえる (protocol の例から取る)。
- [ ] **Step 1 (失敗するテスト):** (a) 偽サーバに対し実 `AppServerClient` が `initialize` → `startSession` → `send` を終える、(b) `tool.proposed` → `approval.request` → 応答 → `tool.completed` → `turn.completed` の順序が `seq` 連番で流れる、(c) `approval.request` に応答が来ないまま `turn.completed` (`aborted`) になれば `approval.cancelled` が先に出る台本、(d) `tool.output.delta` を**送ると**クライアントが `protocol_violation` 等で扱う/無視する (実際の挙動を観察して、期待を protocol の記述に合わせる。ここで観察した事実を T9 の期待にする)、(e) 不正な `seq` (欠落) で `onProtocolError`。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。
- [ ] **Step 5:** commit。

**受け入れ:** 台本の既定値が protocol の例と逐語で一致 (テストで protocol のサンプルを読み込んで比較)。

### Task 9: セッションの状態機械 (reducer)

**UI タスク: いいえ**

**Files:** Create `apps/desktop/src/coding/{reducer.ts,session.ts,undoModel.ts}` と各 `.test.ts`。

**Interfaces:** Consumes: `Session`, `Turn.events`, `SessionEvent`。Produces: `CodingState`（`workspace`, `sessions`, `current: { sessionId, turns: TurnView[], send: SendState }`）、`TurnView { number, sendId, status: 'running'|'complete'|'aborted'|'error'|'unknown', text: string, tools: ToolView[], error?: CodingErrorCode, outcomeUnknown: boolean }`、`ToolView { toolCallId, tool, summary, approval?: 'pending'|'approved'|'rejected'|'cancelled'|'denied', isError?, preview? }`、`reduce(state, event): CodingState`、`useCodingSession(deps)` (`visit`/`stillHere` 規則 D17)。

- [ ] **Step 0:** 4a `features/chat/useChatSession.ts` と `chat/runTurn.ts` (`visit` カウンタ、`finally`) と 4a レビュー I-1/I-2 を読む。`packages/app-server-protocol/src/notifications.ts` で通知型と `turn.error.code` 一覧を確認する。
- [ ] **Step 1 (失敗するテスト):** (a) `message.delta` が本文に連結、`message.completed` で確定、(b) `tool.proposed` で `ToolView` 追加、`approval.resolved` の 4 値、`tool.completed` の `isError`、(c) `turn.error` の `outcomeUnknown` → `unknown`、`code` は固定コードに写像し `message` は状態に**持たない**、(d) `turn.completed.stopReason` 5 値、(e) 接続が閉じた (`closed`) 途中のターンは `unknown`、(f) `send` 開始で**同期的に**前のターンの終端状態が「現在」から外れる (I-2)、(g) `stillHere()` が偽なら `turn.send` しない、最後の await の後で再確認 (I-1。await の間に画面を離れる競合を `FakeClock` 風の手動解決 Promise で作る)、(h) `tool.output.delta` と未知の通知は状態を変えない (T8(d) の観察に合わせる)、(i) `session.warning` は固定の一般文のキーに写像し本文を持たない、(j) `send` が `turn_in_progress` で失敗してもロックが残らない、(k) 429/500/503 相当の失敗でも `session.send` を再送しない (呼び出し回数 1)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: `stillHere` 再確認を消す、`send` 開始のリセットを消す、`finally` を消す → 各々赤。4a の C3 (`stale ? null : createDeps()`) と同型の変異も試して結果を書く。
- [ ] **Step 5:** commit。

**受け入れ:** Review Focus 3, 9, 13。

### Task 10: 承認コントローラ (拒否が既定)

**UI タスク: いいえ**

**Files:** Create `apps/desktop/src/coding/approval/{controller.ts,rules.ts}` と各 `.test.ts`。

**Interfaces:** Produces: `createApprovalController(): ApprovalController { onApprovalRequest(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision>; pending(): PendingApproval[]; decide(approvalId, d: 'approve'|'reject'|'approve_always'): void; cancel(approvalId, reason): void; rejectAll(reason): void }`。`canOfferAlways(req): boolean` (D11 の条件)、`PendingApproval { sessionId, approvalId, toolCallId, req, deadline }`。

- [ ] **Step 0:** `spec/app-server.protocol.md` の approval 節と `ApprovalDecision` の型 (`'approve' | 'reject' | 'approve_always'`) を読む。`apps/cli/src/appserver/approvals.ts` の `canRemember` の扱いを確認。
- [ ] **Step 1 (失敗するテスト):** (a) `decide` が呼ばれるまで解決しない、**UI が何もしなくても最終的に reject** (timeout は `timeoutMs`、偽の時計で)、(b) `signal` abort で reject、(c) `rejectAll` で全部 reject、(d) 未知の `approvalId` の `decide` は何も起こさない、二重 `decide` は 1 度目だけ有効、(e) 9 件目は拒否ではなく**待ち行列** (pending は最大 8 と protocol が言うので、超過は reject で応答し件数を警告に出す)、(f) `approve_always` は `canOfferAlways` が偽なら `approve` に**ならず** reject、(g) `canOfferAlways`: `canRemember:false`/`previewIncomplete`/`hazards` あり/`nonAscii>0`/`mcp__` 接頭のどれでも偽、(h) 例外を投げる購読側 (UI) があってもコントローラは reject を返す、(i) 既定の `onApprovalRequest` を意図的に「全部 approve」へ変えるミュータントを作り、(a)(h) が赤になることを確認する (コード中に変異を残さず、手順として実行して記録)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。
- [ ] **Step 5:** commit。

**受け入れ:** Review Focus 1, 10。`approve` を返す経路は `decide('approve')` の 1 箇所だけ (grep で確認して記録)。

### Task 11: リスク・平易な説明・i18n・固定文

**UI タスク: いいえ** (文言の表。UI は T12 以降)

**Files:** Create `apps/desktop/src/coding/{risk.ts,explain.ts}`、`src/i18n/{ja,en}/coding.ts` (+ i18n の登録)、各 `.test.ts`。

**Interfaces:** Produces: `riskOf(req: ApprovalRequest): 'low'|'medium'|'high'`（D10）、`explainTool(tool: string): { key: ExplainKey; known: boolean }`、`errorText(code: CodingErrorCode | TurnErrorCode): string キー`、`undoConflictText(reason)`、`stopReasonText`。

- [ ] **Step 0:** 4a の i18n の構成 (`src/i18n`、キー同数テスト、`peer text` の閉じた一覧の流儀) を読む。
- [ ] **Step 1 (失敗するテスト):** (a) 全ツール名 9 個と `mcp__x__y`・空・超長・制御文字入りの名前で `explainTool` が閉じた結果 (未知は「外部のツール」)、(b) `riskOf` の表 (D10): 各ツールの基本段階、`hazards`/`nonAscii`/`previewIncomplete`/`canRemember:false` での 1 段階上げ (高は据え置き)、(c) ja/en のキーが同数で、`coding` の全キーが存在、(d) 全 `turn.error.code` (12) と `stopReason` (5) と undo の conflict 理由 (6) と `outside.status` (4) に対応する文がある (protocol から列挙して網羅テスト)、(e) 文言に禁止語 (`セッション`, `トークン`, `diff`, `cwd`, `sandbox`, `approve_always`) が入っていない、(f) 生成された文に `message` (サーバ文) を使っていない。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。
- [ ] **Step 5:** commit。

**受け入れ:** 文言表が protocol の列挙と同数 (列挙が増えたらテストが赤)。

### [レビュー R2: T8〜T11 の敵対的レビュー]

観点: (1) reject の既定がどの経路でも保たれるか、(2) `stillHere` とロックのすり抜け、(3) 台本が protocol と食い違っていないか (tool.output.delta が「来ない」前提を台本が破っていないか)、(4) `canOfferAlways` の条件漏れ (D11 の 5 条件を 1 つずつ外す変異)、(5) 文言に「安心」を過剰に約束する表現がないか (例: 「安全です」)、(6) ミューテーション 5 つ以上。記録は `.superpowers/sdd/2026-12-30-frapto-desktop-phase-4b/task-8-11-review.md`。

### Task 12: デザイン部品 (伝票・差分の帯・リスク印・紐の拡張)

**UI タスク: はい (批評あり)**

**Files:** Create `apps/desktop/src/ui/{Slip.tsx,Patch.tsx,Risk.tsx}`、Modify `ui/tokens.css` (`--slip`, `--patch-add`, `--patch-del`)、`ui/Cord.tsx` (状態 `approving`, `rejected`, `unknown` を足す。既存の 4 形を変えない)、各 `.test.tsx`、`e2e/coding/parts.spec.ts` (部品の一覧ページ。web mode 専用)。

**Interfaces:** Produces: `<Slip state="pending"|"approved"|"rejected"|"cancelled" risk tool>` (子に本文とボタン)、`<Patch lines>` (各行 `{kind:'add'|'del'|'ctx'|'meta', text}`、記号と語を出す)、`<Risk level>` (形: 丸=低 / 三角=中 / 四角=高、語 + 形、色は補助)、`cordShapeOf` の新状態。

- [ ] **Step 0:** `ui/Cord.tsx`、`Entry.tsx`、`Key.tsx`、`tokens.css` を読み、同じ書き方にそろえる。Design plan の原則 2 (許可は重く、拒否は軽く) を確認。
- [ ] **Step 1 (失敗するテスト):** `Risk`: 3 段階それぞれ語と形 (SVG の `<title>` または可視語) を含み、色だけでは区別できない (CSS の `color` を消したスナップショットでも語がある)。`Patch`: 追加行に「追加」、削除行に「削除」のアクセシブルな名前、行頭記号が `＋`/`－`、テキストが**必ず React のテキストノード** (`<script>`・`<img onerror>` の文字列がそのまま文字として出る。`querySelector('script,img')` が null)。`Slip`: `pending` では「拒否」が先にあり、既定フォーカスの対象、Enter で許可されない。`Cord` の新状態が形と語を持つ。`forced-colors` 用の CSS (枠線) がある。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。
- [ ] **Step 5 (UI 共通手順):** ライト/ダーク × 1280/900 を撮り、批評 (見つけたこと/直したこと/残したこと)。**既定の型との照合**: 伝票が「カード」に見えていないか、点線がただの装飾でなく「承認待ち」の意味を持っているか。
- [ ] **Step 6:** commit (批評を本文に)。

### Task 13: ワークスペース入口 (フォルダ選択・Node 不在・信頼表示)

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/{WorkspaceGate.tsx,useWorkspaces.ts}`、各テスト、`e2e/coding/workspace.spec.ts`。

**Interfaces:** Consumes: T5 の `WorkspaceStore`、T6 のコマンド (T7 の代役)。Produces: `WorkspaceGate` は `node_check`→最近のフォルダ/「フォルダを選ぶ」→選んだフォルダの `workspace_check` (git 有無) → `onOpen(workspace)`。状態: `checking`, `node_missing`, `empty`, `ready`, `refused(reason)`, `non_git`。

- [ ] **Step 0:** 4a の `Gate.tsx`/`GateFrame.tsx` の語調と構成を読み、同じ枠 (GateFrame) を使う。
- [ ] **Step 1 (失敗するテスト):** (a) Node が無い/古い/応答なし → 「Node.js が必要です」(ja/en)、**フォルダ選択の前に**出る、起動を試みない、(b) フォルダ未選択 → ボタン 1 つだけ (空状態は次の一手)、(c) `refused` の理由ごとの文 (ルート、ホーム、Frapto 自身、存在しない)、(d) `non_git` なら「元に戻せるのは Frapto のチェックポイントのみです」(spec §8.3 の文を ja/en で固定)、(e) 最近のフォルダは最大 20、消す操作 (`forget`) と、選び直した時に**再検査に通らなければ開けない**、(f) ページ側にパス入力欄が存在しない (`input` がない。パスは Rust の選択だけ)、(g) `trust.get` の結果が「未信頼」の時「このフォルダの設定ファイルは読まれていません」を出す (信頼を与える操作は無い)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。
- [ ] **Step 5〜6:** 共通 UI 手順 + commit。

### Task 14: 過去のセッション一覧と再開

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/{SessionIndex.tsx,useSessionList.ts}`、テスト。

**Interfaces:** Consumes: `AppServerClient.listSessions({cwd})`、`resumeSession({cwd, sessionId})` の `transcript` (最大 100 件)。Produces: `SessionIndex` (左列。最大 50 件、preview 最大 200 文字)。

- [ ] **Step 0:** `packages/app-server-protocol/src/methods.ts` の `session.list` 応答 (`sessions` の項目名、`preview`) を grep で確かめてから、型をそのまま使う。
- [ ] **Step 1 (失敗するテスト):** (a) 一覧の preview は文字として描かれ (HTML 文字列がそのまま見える)、200 文字で切れている場合は切れたと分かる、(b) 0 件の空状態は「新しく始める」、(c) 一覧取得の失敗は固定文 (サーバ文なし)、(d) 再開で `transcript` の各項目 ≤ 4,000 文字が台帳に入り、**ツール出力由来の項目も文字で**、(e) 再開中に別の一覧項目を押しても 2 重に再開しない (ロック)、(f) 上限 `MAX_SESSIONS` (8) を超える要求は `client` のエラーを固定文にする。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。 **Step 5〜6:** 共通 UI 手順 + commit。

### Task 15: 台帳の流れとツール提案のエントリ

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/{Ledger.tsx,ToolEntry.tsx}`、テスト。

**Interfaces:** Consumes: `TurnView`, `ToolView` (T9)、`explainTool`, `riskOf` (T11)、`Cord`, `Risk`, `Patch` (T12)。

- [ ] **Step 0:** 4a `features/chat` の `Entry` の使い方 (モデルの文字だけオペレータ墨色) を読む。
- [ ] **Step 1 (失敗するテスト):** (a) 1 ターンが「依頼 → 作業 (ツールごと) → 返答」の順、(b) ツール行に固定の説明 (D14)、対象パス (文字)、**モデルの説明は別枠 (オペレータ墨色) で、固定説明の代わりにならない**、(c) `isError` のツールは形と語 (「失敗」)、(d) ターンが `unknown` の時は「結果不明: ファイルが変わっている可能性があります」と紐 `unknown`、**完了の語が無い**、(e) 進行中のターンは紐が流れる形 + 語「作業中」、(f) 過去の終端ターンが「現在の答え」に見えない (T9 の `sendId` に結びつく。送信直後の 1 フレームでも)、(g) `preview` (500 文字) は文字で、`<b>` 等がそのまま出る、(h) 返答の本文は Markdown として解釈しない (リンクを作らない。4a の返答の描き方に合わせる)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。 **Step 5〜6:** 共通 UI 手順 + commit。

### Task 16: 承認の伝票

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/Slip.tsx` (T12 の `ui/Slip` を使う承認用の組み立て)、`AlwaysDialog.tsx`、テスト。

**Interfaces:** Consumes: `ApprovalController` (T10)、`explainTool`、`riskOf`、`canOfferAlways`。

- [ ] **Step 0:** T10 と Design plan の原則 2 を読み直す。
- [ ] **Step 1 (失敗するテスト):** (a) 伝票の読み上げ順: 固定説明 → リスク (語) → 対象 → 残り時間 → [拒否] [許可]、(b) **初期フォーカスは「拒否」**、Enter は許可を起動しない、Space/クリックのみ、(c) 「今回のセッションでは毎回許可」は `canOfferAlways` が真の時だけ存在し、押すと確認ダイアログ (範囲: この 1 つのコマンド/ファイルを、このセッションが終わるまで) が出て、ダイアログで「はい」を選ぶまで `approve_always` は送られない、**Esc は何も承認しない**、(d) 残り時間の表示は `timeoutMs` から偽の時計で減り、0 で「時間切れ: 拒否しました」に変わる、(e) `approval.cancelled` 後は押しても何も起きない (ボタン無効 + 固定文「取り消されました」)、(f) 複数同時は上から順に、先頭だけ操作可能、(g) `command` は等幅で全文 (`MAX_ACTION_COMMAND_CHARS` 64,000 まで)、長い場合は伝票内スクロール、(h) 画面がアンマウントされたら reject が送られる、(i) 切り取り線の動きは `prefers-reduced-motion` で無し。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: 初期フォーカスを「許可」に、Enter で許可 → 赤。
- [ ] **Step 5〜6:** 共通 UI 手順 + commit。

### Task 17: 差分の表示

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/{DiffView.tsx,ChangeRail.tsx}`、`src/coding/diffLines.ts` と各テスト。

**Interfaces:** Produces: `parseDiffLines(diff: string): { lines: PatchLine[]; omitted: number }` (D13: 既定 80 行、展開で `MAX_ACTION_DIFF_CHARS` まで)、`DiffView`、`ChangeRail` (このやり取りで触ったファイルの一覧。`summary.paths` ≤ 50 件から、文字として)。

- [ ] **Step 0:** `packages/agent-core/src/tools/diff.ts` の出力形 (3 行の文脈、`\ No newline at end of file`、`… (K more lines; …)` の最終行) を読み、パーサをそれに合わせる。
- [ ] **Step 1 (失敗するテスト):** (a) 追加/削除/文脈/メタ行の分類 (`+++`/`---` 行、`\ No newline`)、(b) 80 行で切り「残り n 行を表示」、展開しても 200,000 文字で止まり「ここまでしか表示できません」、(c) **敵対的な差分**: `<script>`, `<img src=x onerror=…>`, `javascript:` のリンク風、BiDi 制御 (U+202E, U+2066〜U+2069)、ゼロ幅 (U+200B 〜 U+200D)、NUL、U+0085、サロゲートの欠け、10 万文字の 1 行 → すべて文字として描かれ要素が増えず、BiDi 制御は可視の印で見せる (そのまま描くと行の見え方が反転するため、`createDisplay` の規則とぶつけず**サーバの既出力を二重に処理しない**ので、ここでは制御文字を見える記号 (例: `⟦U+202E⟧`) に置換する純粋関数を `diffLines.ts` に持つ。サーバが既にエスケープしている場合は何も変わらないことをテスト)、(d) 1 行が長くてもページ幅が変わらない (`scrollWidth` を測る E2E)、(e) `previewIncomplete:true` の時は伝票と同じ場所に「一部しか表示していません」、(f) 空の差分は「変更なし」、(g) `dangerouslySetInnerHTML` が無い (`grep` のテスト: `src/features/coding` と `src/ui` にこの語が出ない)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: 行頭記号を出さない (色だけ) → a11y テストが赤。
- [ ] **Step 5〜6:** 共通 UI 手順 + commit。

### Task 18: 元に戻す

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/UndoPanel.tsx`、`src/coding/undoModel.ts` (T9 で骨組み、ここで完成)、テスト。

**Interfaces:** Consumes: `Session.undo(params, { timeoutMs })`。Produces: `UndoPanel`（`report` → 表示、`needsConfirmation` を 1 パスずつ、`confirmPaths` の組み立て)。

- [ ] **Step 0:** `packages/app-server-protocol/src/methods.ts` の `session.undo` (本書 D15 の項目) と `docs/cli.md` の undo の節を読む。
- [ ] **Step 1 (失敗するテスト):** (a) ターン実行中はボタンが無効で理由を言う、`turn_in_progress`/`disabled`/`nothing` の各文、(b) `report` の各配列が件数上限 (300) で「一覧は途中までです」(`truncated`)、(c) `needsConfirmation` は**1 パスずつ**のチェックで、「すべて選択」が存在しない、選んだ分だけ `confirmPaths` (最大 50。超過は分割して再実行を促す)、(d) `.env`/`.git` の印 (`flags`) を語にする、(e) `restoreOutsidePaths` はワークスペース外の各ファイルに個別の確認、(f) `force` は `modified_after` の各ファイルの個別の明示の選択でだけ、`force` をまとめて立てない (送信される params に `force` が入るのは、選ばれたファイルだけを対象にした再実行であることをテスト)、(g) `shellRan:true` で常に「コマンドで起きた変更は元に戻せません」、(h) `fullyUndone:false` で「完了」と書かない、(i) 60 秒 timeout → 「結果不明: 元に戻せたか分かりません。ファイルを確認してください」、再試行ボタンは**自動ではなく**人が押した時だけ、(j) パスは文字として (制御文字・BiDi を T17 と同じ置換)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: 「すべて選択」を足す、`force` を既定 true → 赤。
- [ ] **Step 5〜6:** 共通 UI 手順 + commit。

### Task 19: 入力欄・モード・中断

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/{Composer.tsx,ModePicker.tsx}`、テスト。

**Interfaces:** Consumes: `useCodingSession` (T9)。`MAX_SEND_TEXT_BYTES` 524,288 (送信前に UTF-8 バイトで検査)。

- [ ] **Step 0:** 4a `features/composer` (IME、Enter の扱い、未送信の下書き) を読み同じ規則にする。
- [ ] **Step 1 (失敗するテスト):** (a) IME の変換中の Enter は送信しない、(b) 送信中は入力欄が「止める」ボタンに変わり、押すと `interrupt` を 1 度だけ (連打で増えない)、`turn.completed(aborted)` を待つ間「止めています」、(c) 止めた後の承認待ちは reject、(d) 524,288 バイト超は送らず、何バイト超えたかを言う (文字数でなく実際のバイト)、(e) `ModePicker`: 2 つだけ。`auto-edit` に切り替える時は確認ダイアログ (何が確認なしになるか)、**起動をまたいで記憶しない** (アンマウント→再マウントで `suggest`)、`full-auto` は存在しない (DOM にも i18n にも)、(f) 接続が閉じたら入力欄は無効になり「つなぎ直す」(T20) を出す、(g) 空白だけの送信は不可、(h) 下書きはセッション切替で失われない (4a の規則)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。 **Step 5〜6:** 共通 UI 手順 + commit。

### Task 20: 統合 (CodingScreen、ナビ、終了時の扱い)

**UI タスク: はい**

**Files:** Create `apps/desktop/src/features/coding/CodingScreen.tsx`、Modify `src/App.tsx` (チャットとコーディングの切り替え)、`src/features/chat/useChatNav.ts` (必要最小限)、`src/coding/appserver.ts` (実体の結線)、テスト。

**Interfaces:** Consumes: T5〜T19 の全て。

- [ ] **Step 0:** 4a `App.tsx` と `Gate.tsx` のゲートの順序 (ストア不可 → ルート無し) を読み、Relay が未接続の時のコーディング画面の扱い (接続ゲートを再利用) を決めて書く。
- [ ] **Step 1 (失敗するテスト):** (a) ワークスペースを開く時だけ `appserver_start` が呼ばれる (チャット画面では呼ばれない)、(b) 画面を離れる (チャットへ切替) と `appserver_stop`、未応答の承認は reject、(c) 再入場で状態が持ち越されず、前の承認が残らない (Review Focus 9)、(d) 接続が閉じたら「つなぎ直す」: 再起動は人が押した時だけ、**進行中だったターンは結果不明のまま**残る、(e) `createRunTurnDeps` 相当の結線 (実 `AppServerClient`、実 `createApprovalController`、`onApprovalRequest` が reject 既定) が**配線として**テストされる (4a レビュー「結線に無テスト」の再発防止)、(f) Relay の接続エラーは認証バナーと取り違えない、(g) Node 不在でもチャット画面は動く (4a の機能が壊れない)。
- [ ] **Step 2〜4:** 失敗 → 実装 → V。ミューテーション: `stop` の呼び出しを消す → (b) が赤。
- [ ] **Step 5〜6:** 共通 UI 手順 + commit。

### [レビュー R3: T12〜T20 の敵対的レビュー]

観点: (1) 承認の reject 既定、押し違い (フォーカス、Enter、ダブルクリック、ダイアログの Esc、速い連打)、(2) 信頼しない文字の描画 (T17 の敵対リスト + 部品ごとに別の入力)、(3) 「安全」「完了」の過剰な表現、(4) 画面離脱や再入場での状態漏れ、(5) forced-colors と reduced-motion、(6) 4a の機能の退行 (チャット画面の E2E 全緑)、(7) ミューテーション 8 つ以上、(8) 「伝票」のデザインが既定の型 (モーダル/カード) に戻っていないか。記録は `task-12-20-review.md`。

### Task 21: E2E のハーネスとシナリオ

**UI タスク: いいえ (ただし撮影と批評は T22 でまとめる)**

**Files:** Modify `apps/desktop/e2e/support/{shell.ts,secrets.ts,scenes.ts}`、Create `e2e/support/fakeServer.ts`、`e2e/coding/{approve,deny,always,interrupt,crash,undo,hostile,workspace,nonode}.spec.ts`。

**Interfaces:** Consumes: T8 の偽サーバ (Node の子プロセスを `invoke`/Channel 代役に繋ぐ)。

- [ ] **Step 0:** 4a の E2E 規約 (no-fixed-sleeps ガード、`secrets.ts` の走査、`measure.ts`) を読み、新しいシナリオがこれらを回避していないことを確認。4a レビューの「秘密走査は状態の流出先・SSE 本文・Map/Set・キャッシュ内容が対象外」を、今回の**Channel のイベント本文、`appserver_write` の引数、localStorage/IndexedDB/DOM 属性**に足す。
- [ ] **Step 1 (失敗するテスト = シナリオ):** (1) 承認→ファイル変更→差分→元に戻す、(2) 拒否で `tool.completed` が `isError` でなく「拒否しました」、(3) 「毎回許可」の確認ダイアログを経て `approve_always` が 1 度だけ、(4) 止める (`interrupt`) → `aborted`、(5) **子が途中で死ぬ** → 「結果不明」、再試行されない、承認が reject、(6) 敵対的なツール出力と差分 (T17 の一覧 + 返答本文に `<img onerror>`)、(7) 9 件の同時承認、(8) Node 不在のゲート、(9) `/` を選ぶと `refused`、(10) **トークンの走査**: シナリオ中の全ネットワーク・Channel・invoke の引数・DOM・storage に Relay トークン (テスト用に生成した既知の文字列) が出ない、(11) `appserver_write` に `trust.grant` を DOM から作れない (ページからは呼べない。代役の `calls` に `trust.grant` が現れない)、(12) `tool.output.delta` を送る偽サーバでも画面が壊れない。
- [ ] **Step 2〜4:** 失敗 → 実装 → 全緑。no-fixed-sleeps ガードが緑。
- [ ] **Step 5:** commit。

**受け入れ:** 4a の E2E も緑のまま。実 Rust・実 Tauri・実 `frapto` は使っていない (UNVERIFIED に明記)。

### Task 22: 仕上げ (a11y・マトリクス・デザイン検査・文書・CI・サイズ計測)

**UI タスク: はい (まとめての批評と撮影)**

**Files:** Modify `apps/desktop/e2e/coding/design.spec.ts` (機械的プローブ)、`docs/desktop.md` (コーディング画面の節: 起動方法、環境変数、権限、制限、UNVERIFIED)、`docs/desktop-acceptance.md` (実機で確かめる手順)、`.github/workflows/desktop.yml`、`docs/superpowers/plans/2026-12-30-frapto-desktop-phase-4b-followups.md` (残課題)、`CLAUDE.md` (Desktop の現状 1 行)、`apps/desktop/scripts/measure-size.mjs` (新規、読み取りのみ)。

- [ ] **Step 0:** `docs/desktop.md` と `docs/desktop-acceptance.md` の既存の書き方、`docs/perf.md` のサイズ記録を読む。
- [ ] **Step 1 (失敗するテスト):** (a) Design plan の機械的プローブ: 影・グラデーション無し、角丸 ≤ 6px、オペレータ墨色は `data-author="model"` の文字だけ、承認ボタンの順序と既定フォーカス、リスクの語と形、(b) axe 違反 0 (ライト/ダーク × 1280/900 × 全画面状態)、(c) forced-colors (Playwright の `forcedColors: 'active'`) で紐・帯・リスクの形が見える、(d) 400% ズーム相当 (幅 320px) で横スクロールなし、(e) キーボードのみで「フォルダ選択 → 送信 → 拒否 → 許可 → 元に戻す」が終わる、(f) 文書の主張テスト: `docs/desktop.md` が「最小の環境」「安全です」等の過剰表現を含まない (禁止語テスト)、`docs/desktop.md` に UNVERIFIED の節がある。
- [ ] **Step 2〜4:** 失敗 → 実装 → 緑。`measure-size.mjs`: ビルド済みのファイル (`frapto-relay` sidecar、`frapto.mjs`、`dist/`) の**バイト数だけを表にして出力**し、合計が 60 MB を超えるかを言う。実行できた範囲 (この環境では `frapto.mjs` と `dist/` のみ。Relay は `prepare-sidecar` 済みの時だけ) を書き、Tauri のインストーラの実寸は UNVERIFIED と明記。
- [ ] **Step 5:** フォローアップ文書に、4a フォローアップの未解決項目のうち 4b で触れたもの/触れなかったものを分けて書く (`full-auto` の警告ダイアログ、Node 同梱、チェックポイント一覧、Monaco、SIGKILL の制限、Windows の停止、macOS/Windows の孤児掃除、`session.warning` の解釈)。
- [ ] **Step 6:** 共通 UI 手順 (全画面のまとめ撮影と批評) + V 全体 + commit。

### [レビュー R4: T21〜T22 と全体の敵対的レビュー]

観点: (1) 文書が実装を超えて約束していないか (「安全」「元に戻せる」「常に許可」)、(2) E2E の網の穴 (秘密の走査の対象、偽サーバが本物より甘い点)、(3) CI (`desktop.yml`) が CLI バンドルを作ってから `prepare-sidecar` を走らせる順序、(4) 4a の退行、(5) `git diff --stat 8313449 HEAD -- relay/ spec/` が空、(6) 新規 npm 依存 0 (`pnpm-lock.yaml` の差分)、(7) ミューテーションの生き残り一覧と理由。記録は `task-21-22-review.md`。

---

## UNVERIFIED (この環境では確かめていないこと)

- Rust の実際のプロセス起動・パイプ・停止の順序、`tauri::ipc::Channel` の挙動、`tauri-plugin-dialog` の `blocking_pick_folder` の API 形とネイティブのダイアログ。
- `frapto app-server` を実際に Desktop から起動した動作 (CLI 単体と `@frapto/app-server-client/node` の `spawnAppServer` は CLI 側のテストで確認済みだが、Desktop の Rust 経由は未確認)。
- macOS/Windows での起動・停止・`FRAPTO_CHILD_MARK` 掃除 (Linux の `/proc` 限定)・`TerminateProcess`。
- 利用者の Node の探索 (`PATH` の実環境差、Windows の `node.exe`、nvm などの shim)。
- bun 単一バイナリでの app-server (docs/cli.md: 未検証、ライセンス通知が未同梱)。
- 配布サイズの実数 (§14 の 60 MB 目標に対して。Relay 約 22 MB + アプリ + `frapto.mjs` 約 1.9 MB。インストーラの実寸は未計測)。
- WebView 上の描画、IME、スクリーンリーダー、400% ズームの実機挙動。
- `SIGKILL` 後に shell の子が残る問題 (protocol の既知の制限。軽減策は書かない)。
- プロキシ環境 (`HTTPS_PROXY`) での CLI → Relay の接続。
- 非エンジニアの被験者による §13 の完了条件の確認 (実機と人が要る)。

## 完了条件

- T1〜T22 が完了し、各タスクで V が緑 (Rust を含むタスクは `cargo test` の結果、または「未実行」とその理由を明記)。
- レビュー R1〜R4 の記録があり、重大/重要の指摘が全て直っている。生き残ったミューテーションは理由付きで一覧化されている。
- Review Focus 14 行すべてに対応するテストがあり、E2E 12 シナリオが緑。
- `git diff --stat 8313449 HEAD -- relay/ spec/` が空。`pnpm-lock.yaml` に外部の新規 npm パッケージがない。`capabilities/default.json` に shell/fs/dialog/http/opener/sql の権限がない。
- 承認の応答が `approve` になる経路が「人の明示の操作」の 1 つだけであることを grep とミューテーションで確認し、記録している。
- `docs/desktop.md` と `docs/desktop-acceptance.md` が、実機で確かめる手順と UNVERIFIED を正直に載せている。§13 Phase 4b の完了条件 (非エンジニアの被験者が説明なしで選ぶ・頼む・承認・元に戻す) は**実機で未確認**であることを明記している。
