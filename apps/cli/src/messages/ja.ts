// SPDX-License-Identifier: Apache-2.0
//
// en.ts の日本語版。キーとプレースホルダー（{name}）は en.ts と完全に一致させる（messages.test.ts が検査する）。
import type { en } from './en.ts';

export const ja: Record<keyof typeof en, string> = {
  // ---- コマンドライン
  'usage.hint': '使い方は "frapto --help" で確認できます。',
  'usage.unknown_option': '不明なオプションです: {name}',
  'usage.unknown_option_plain': '不明なオプションです',
  'usage.unknown_option_secret':
    '不明なオプションです: {name}。秘密を受け取るオプションはありません。Relay のトークンは relay.json（Relay が書き出します）か、環境変数 FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN から読みます。',
  'usage.missing_value': 'オプション {name} には値が必要です',
  'usage.unexpected_value': 'オプション {name} は値を取りません',
  'usage.duplicate': 'オプション {name} が複数回指定されています',
  'usage.bad_approval': 'オプション {name} は次のいずれかにしてください: {allowed}',
  'usage.bad_output_format': 'オプション {name} は "text" か "json" にしてください',
  'usage.output_format_needs_print': 'オプション {name} は -p と一緒にだけ使えます',
  'usage.bad_max_tool_calls': 'オプション {name} は 1 から {max} までの整数にしてください',
  'usage.bad_route':
    'オプション {name} はルート名（空白なしの表示可能な文字、100 文字まで）にしてください',
  'usage.bad_cwd': 'オプション {name} のディレクトリ名は使えません',
  'usage.bad_resume':
    '再開するセッションは "latest" かセッション ID（s_ に続く 16 文字）で指定してください。--resume の直後の単語は ID として扱われます。"latest" の意味にするには --resume をプロンプトの後ろに置いてください',
  'usage.resume_conflict': '--resume、--continue、resume コマンドのうち 1 つだけ指定してください',
  'usage.resume_with_no_session': '--no-session ではセッションを再開できません',
  'usage.unexpected_argument':
    '余計な引数があります。プロンプトには -p（または exec コマンド）が必要です',
  'usage.empty_prompt': 'プロンプトが空です',
  'usage.prompt_needs_input':
    'プロンプトがありません。-p の後ろに書くか、標準入力から渡してください',
  'usage.prompt_too_large': 'プロンプトが {limit} バイトを超えています',
  'usage.bad_stdin': '標準入力のプロンプトが正しいテキスト（NUL を含まない UTF-8）ではありません',
  'usage.stdin_read': '標準入力を読めませんでした',
  'usage.app_server_conflict': 'オプション {name} は app-server コマンドとは併用できません',
  'usage.app_server_only': 'オプション {name} は app-server コマンド専用です',
  'usage.bad_max_sessions': 'オプション {name} は 1 から {max} までの整数にしてください',
  'usage.bad_approval_timeout': 'オプション {name} は {min} から {max} 秒までの整数にしてください',
  'usage.bad_parent_pid': 'オプション {name} はプロセス ID（正の整数）にしてください',

  // ---- cli.toml
  'config.syntax': 'cli.toml が正しい TOML ではありません（{line} 行目、{column} 桁目）',
  'config.unknown_key': 'cli.toml: 不明な設定 "{key}" があります',
  'config.unknown_key_plain': 'cli.toml: 不明な設定があります（名前は表示しません）',
  'config.secret_key':
    '秘密は cli.toml に書けません。Relay のトークンは relay.json か、環境変数 FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN から読みます。',
  'config.secret_key_named':
    '秘密は cli.toml に書けません（"{key}" は秘密の名前のように見えます）。秘密は値ではなく環境変数の名前（env_passthrough）で渡してください。Relay のトークンは relay.json か、環境変数 FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN から読みます。',
  'config.hard_linked':
    'cli.toml に複数の名前（ハードリンク）があり、ほかの場所から書き換えられる可能性があるため使いません。自分の設定ディレクトリに 1 つだけ置いてください',
  'config.wrong_type': 'cli.toml: "{key}" の値が正しくありません',
  'config.out_of_range': 'cli.toml: "{key}" の値が範囲外です（{min} から {max}）',
  'config.secret_value': 'cli.toml: "{key}" の値が秘密のように見えるため受け付けませんでした',
  'config.unsafe_file': 'cli.toml が他のユーザーに書き換え可能か、他人の所有のため使いません',
  'config.not_regular': 'cli.toml が通常のファイルではありません',
  'config.too_large': 'cli.toml が {limit} KiB を超えています',
  'config.not_text': 'cli.toml が正しいテキスト（NUL を含まない UTF-8）ではありません',
  'config.io': 'cli.toml を読めません',
  'config.too_deep': 'cli.toml の入れ子が深すぎます',
  'config.dangling':
    'cli.toml は存在しないファイルへのリンクのため、既定値を使います（制限と保護パスも既定値になります）',
  'config.user_rules':
    'permissions.toml（設定ディレクトリにある自分用のルール）に問題があるため、何も実行しませんでした: {problem}',
  'config.bad_env_dir':
    '環境変数 {name} は絶対パスで指定してください（相対パスや ~ で始まる値は使えません）',
  'config.dir_in_workspace':
    'Frapto の {what} ディレクトリが作業ディレクトリの中にあります（プロジェクトが書き換えられます）。別のディレクトリで起動するか、FRAPTO_HOME を別の場所にしてください',
  'config.context_combination':
    'cli.toml: [context] の設定が両立しません。圧縮は直近のやり取りと要約を残し、その合計が window_tokens の 60% に収まる必要があります。window_tokens を大きくするか、keep_recent_tokens または summary_max_tokens を小さくしてください',
  'config.sandbox_combination':
    'cli.toml: サンドボックスが必須の設定なのに、sandbox = "off" のサーバーがあります（その行を消すか、モードを "auto"・require_sandbox を false にしてください）',
  'config.in_workspace':
    'cli.toml が作業ディレクトリの中のファイル（またはその実体）なので使いません。プロジェクトが書き換えられるためです。設定は自分の設定ディレクトリに置いてください',
  'config.group_writable':
    'cli.toml がグループに書き込み可能です。変更できるのは自分だけにしてください',
  'config.passthrough_secret':
    'shell.env_passthrough が {name} をすべてのコマンドに渡します。名前が秘密のように見えます',
  'config.passthrough_frapto':
    'shell.env_passthrough に {name} があります。FRAPTO_* は渡されません',
  'config.passthrough_dangerous':
    'shell.env_passthrough が {name} を渡します。プログラムのコードの読み込み方を変えられます',

  // ---- 実行の準備での警告
  'warn.no_session': '--no-session で実行中: 何も保存されず、この実行では /undo も使えません。',
  'warn.journal_failed':
    'undo ジャーナルを開けませんでした。このセッションでは /undo は使えません。',
  'warn.project_cli_toml':
    'このプロジェクトに .frapto/cli.toml があります。無視します。読むのはユーザー設定フォルダーの自分の cli.toml だけです。',
  'warn.summarizer_route_unknown':
    'cli.toml の [context] summarizer_route "{route}" はリレーのモデル一覧にありません（別名は一覧に出ないため、使えることもあります）。使えない場合、圧縮は失敗し、圧縮なしで会話を続けます。',
  'warn.home_root':
    '作業ディレクトリがホームディレクトリか、それを含んでいます。秘密を含むファイルがあるかもしれません。プロジェクトのディレクトリで frapto を起動してください。',
  'warn.media_on':
    '画像・動画の生成が有効です（[media] enabled = true）。generate_image と generate_video は料金がかかります。呼び出しのたびに（full-auto でも）確認し、費用の上限（画像は 1 回 ${image} まで、動画は 1 回 ${video} まで）を表示します。このセッションで使える合計は最大 ${session} で、各呼び出しの上限額で数え、この frapto プロセスのメモリにだけ持ちます（/new・/resume・/trust では保たれ、frapto を終了して起動し直すと 0 に戻ります）。ファイルはプロジェクト内の {dir}/ にだけ保存し、既存のファイルは上書きしません。',
  'warn.sandbox_none':
    'シェルのサンドボックス（[sandbox] mode = "auto"）はここでは使えません（理由: {reason}）。シェルコマンドはサンドボックスなしで実行され、結果にもそう表示されます。',
  'warn.sandbox_required_none':
    'シェルのサンドボックスが必須（[sandbox] mode = "required"）ですが、使えません（理由: {reason}）。run_command は何も実行しません。',
  'warn.mcp_not_sandboxed':
    'MCP サーバー "{server}" はサンドボックスなしで動いています: あなたのユーザー権限のまま（ネットワークも ~/.ssh などのファイルも）実行されます。ツールの呼び出しは毎回確認されますが、サーバーのプロセス自体は隔離されていません。変えるには [sandbox] mode = "auto"、または [mcp] require_sandbox = true を設定してください。',
  'warn.mcp_server_failed':
    'MCP サーバー "{server}" を起動できませんでした（{failure}）。このサーバーなしで続けます。',
  'warn.mcp_tool_dropped': 'MCP サーバー "{server}": ツール {tool} を除外しました（{reason}）。',
  'warn.mcp_unnamed_tool': '（名前なし）',
  'warn.mcp_bad_server_name':
    'MCP: 使えないサーバー名があります（使えるのは a-z、0-9、_、-、24 文字まで）。そのサーバーは起動しません。',
  'warn.mcp_duplicate_server':
    'MCP: "{server}" という名前のサーバーが重複しています。2 つ目は無視し、1 つ目を使います。',
  'warn.mcp_bad_server_config':
    'MCP サーバー "{server}" の設定に使えない数値があるため、起動しません。',
  'warn.mcp_too_many_servers':
    'MCP サーバー "{server}" は起動しません: 同時に動かせるサーバーは {max} 個までです。',
  'warn.mcp_tools_capped':
    'MCP サーバー "{server}": ツール {count} 個を除外しました（全体で使えるツールは {max} 個までです）。',
  'warn.mcp_definitions_capped':
    'MCP サーバー "{server}": ツール {count} 個を除外しました（ツール定義は全体で {max} バイトまでです）。',
  'warn.mcp_tools_truncated':
    'MCP サーバー "{server}" は使える数より多くのツールを返しました（1 サーバーあたり {max} 個まで）。',
  'warn.mcp_tool_blocked':
    'MCP サーバー "{server}" がセッション開始時と変わりました: {tools} はこのセッションでは呼び出せません（定義が変わった、またはツールが無くなったため遮断）。今のサーバーを使うには新しいセッションを始めてください。',
  'warn.mcp_reason.bad_shape': 'ツール定義の形ではありません',
  'warn.mcp_reason.bad_name': '名前が使えません',
  'warn.mcp_reason.schema_not_object': '引数がオブジェクトのスキーマではありません',
  'warn.mcp_reason.schema_too_big': 'スキーマが大きすぎます',
  'warn.mcp_reason.schema_too_deep': 'スキーマの入れ子が深すぎます',
  'warn.mcp_reason.schema_too_many_properties': 'スキーマのプロパティが多すぎます',
  'warn.mcp_reason.external_ref': 'スキーマが外部を参照しています',
  'warn.mcp_reason.not_json': '定義が単純な JSON ではありません',
  'warn.mcp_reason.collides_with_existing': '同じ名前のツールが既にあります',
  'warn.mcp_reason.ambiguous': '同じサーバーの別のツールと名前が紛らわしいです',
  'warn.mcp_note': 'MCP: {problem}',
  'warn.mcp_start_failed': 'MCP サーバーを起動できませんでした。サーバーなしで続けます。',
  'warn.mcp_tool_refused': 'MCP ツール "{name}" をセッションに追加できなかったため、使えません。',
  'tui.status.sandbox_off': 'シェルのサンドボックス: オフ',
  'tui.status.sandbox_on': 'シェルのサンドボックス: {kind}、ネットワークは遮断されていません',
  'tui.status.sandbox_on_cut':
    'シェルのサンドボックス: {kind}、ネットワーク遮断。ただし /run と /tmp の外にあるホストの UNIX ソケットには接続できる場合があります',
  'tui.status.sandbox_none':
    'シェルのサンドボックス: なし（理由: {reason}）。コマンドはサンドボックスなしで実行されます',
  'tui.help.mcp': 'MCP サーバーの状態、ツール、サンドボックスを表示する',
  'tui.help.sandbox': 'シェルコマンドがサンドボックスで動くかどうかと、その理由を表示する',
  'tui.status.mcp': 'MCP サーバー: {count} 件（準備完了 {ready}、未完了 {other}）。/mcp を参照',
  'tui.status.mcp_blocked': 'ブロック中の MCP ツール: {count} 件。/mcp を参照',
  'tui.status.mcp_short': 'MCP 準備完了 {ready}/{count}',
  'tui.status.mcp_short_bad': 'MCP 準備完了 {ready}/{count}、要確認 {bad}',
  'tui.mcp.none': 'MCP サーバーは設定されていません。',
  'tui.mcp.title': 'MCP サーバー: {count} 件',
  'tui.mcp.server': '  {name}: {state}、ツール: {tools}',
  'tui.mcp.state.starting': '起動中',
  'tui.mcp.state.ready': '準備完了',
  'tui.mcp.state.idle': '待機中',
  'tui.mcp.state.reconnecting': '再接続中',
  'tui.mcp.state.failed': '失敗',
  'tui.mcp.state.disabled': '無効',
  'tui.mcp.state.unknown': '不明',
  'tui.mcp.dropped': '    追加されなかったツール: {count}',
  'tui.mcp.blocked': '    ブロック中: {count}（承認後に定義が変わりました）',
  'tui.mcp.failure': '    失敗の理由: {code}',
  'tui.mcp.failure.start_failed': 'サーバーを起動できませんでした（{code}）',
  'tui.mcp.failure.startup_timeout': 'サーバーが時間内に応答しませんでした（{code}）',
  'tui.mcp.failure.protocol': 'サーバーのプロトコルを解釈できませんでした（{code}）',
  'tui.mcp.failure.crashed': 'サーバーが予期せず停止しました（{code}）',
  'tui.mcp.failure.sandbox_required': 'サンドボックスが必須ですが、利用できません（{code}）',
  'tui.mcp.failure.aborted': '起動が取り消されました（{code}）',
  'tui.mcp.detail': '    サンドボックス: {sandbox}、作業ディレクトリ: {cwd}',
  'tui.mcp.sandbox.active': '有効',
  'tui.mcp.sandbox.none': 'なし',
  'tui.mcp.sandbox.off': 'オフ',
  'tui.mcp.cwd.private': '専用',
  'tui.mcp.cwd.project': 'プロジェクト',
  'tui.mcp.unsandboxed':
    '    サンドボックスなし: このサーバーはあなたのユーザー権限とネットワークをそのまま使います',
  'tui.sandbox.note_off': 'シェルコマンドはあなたのユーザー権限のまま実行されます。',
  'tui.sandbox.note_active':
    'サンドボックスはシェルコマンドが触れる範囲を狭めますが、コマンドが安全になるわけではありません。',
  'tui.sandbox.note_none':
    'シェルコマンドが触れる範囲を制限するものはありません。慎重に承認してください。',
  'tui.sandbox.note_refuse':
    'サンドボックスが使えるようになるまで、シェルコマンドは実行されません。',
  'tui.sandbox.mcp': 'MCP サーバーのサンドボックスは別です。/mcp を参照してください。',
  'tui.approval.external': '外部ツール（信頼できません）: MCP サーバー由来で、毎回確認します',
  'tui.status.sandbox_refuse':
    'シェルのサンドボックス: 必須ですが使えません（理由: {reason}）。コマンドは実行されません',
  'warn.project_allow_ignored':
    '.frapto/permissions.toml の許可ルール {count} 件を無視します。このプロジェクトはまだ信頼されていません（-p では信頼を記録できません）。',
  'warn.project_allow_ignored_ask':
    '.frapto/permissions.toml の許可ルール {count} 件を無視します。このプロジェクトはまだ信頼されていません。/trust と入力すると内容を確認して決められます。',
  'warn.rules_problem': '権限ルール: {problem}',
  'warn.session_problem': 'セッション: {problem}',
  'warn.env_relay':
    'Relay は FRAPTO_RELAY_URL から取得され、このマシン上にありません。プロンプトとファイルの内容が {host} に送られます',
  'warn.instructions_untrusted':
    'このプロジェクトの指示（FRAPTO.md / AGENTS.md）は、まだ信頼されていないため使いません。',
  'warn.instructions_untrusted_ask':
    'このプロジェクトの指示（FRAPTO.md / AGENTS.md）は、まだ信頼されていないため使いません。/trust と入力すると内容を確認して決められます。',
  'warn.instructions_skipped': '指示ファイル: {problem}',
  'warn.full_auto_flag':
    '--approval full-auto: 常に確認が必要なもの（-p では拒否されます）を除き、コマンドと編集を確認なしで実行します。',
  'warn.full_auto_config':
    'cli.toml に approval = "full-auto" がありますが、-p では --approval full-auto を付けない限り使いません。auto-edit で実行します。',
  'warn.relay': 'Relay の警告: {problem}',

  // ---- Relay を使えない（Relay クライアントの固定の英文が {message} に入る）
  'relay.not_running':
    '動作中の Frapto の Relay が見つかりません。次で起動してください: frapto-relay serve（別の場所の Relay は FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN で指定）。原文: {message}',
  'relay.unhealthy':
    'Relay が正常に応答しません。再起動してください: frapto-relay serve。原文: {message}',
  'relay.unsupported_version':
    'この frapto が対応していない版の Relay です。frapto と Relay を同じリリースに更新してください。原文: {message}',
  'relay.insecure_url':
    '安全でない Relay のアドレスのため、トークンを送りません。Relay を再起動してください: frapto-relay serve。原文: {message}',
  'relay.bad_file':
    'relay.json が使えません。Relay を再起動して書き直させてください: frapto-relay serve。原文: {message}',
  'relay.bad_env':
    '環境変数の指定が正しくありません（FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN は両方必要です）。原文: {message}',
  'relay.not_a_relay':
    'そのアドレスで応答したのは Frapto の Relay ではありません。Relay を起動してください: frapto-relay serve。原文: {message}',

  // ---- エラー
  'error.unexpected': '予期しない失敗: {message}',
  'error.session': 'セッション: {message}',
  'error.checkpoint': 'チェックポイント: {message}',
  'error.interrupted': '中断されました',

  // ---- -p
  'print.stop.max_tool_calls': '停止: 1 ターンのツール呼び出しの上限に達しました',
  'print.stop.budget': '停止: トークンまたは時間の予算を使い切りました',
  'print.stop.context_full':
    '停止: 会話がモデルのコンテキストウィンドウに収まらなくなり、圧縮もできませんでした。新しい会話を始めるか、cli.toml の [context] window_tokens を確認してください',
  'print.stop.length': '回答が途中で切れました: モデルが出力の上限に達しました',
  'print.stop.content_filter': '回答はプロバイダーのコンテンツフィルターにより差し止められました',
  'print.stop.error': '停止: リクエストが失敗しました',
  'print.stop.aborted': '停止: 中断されました',
  'print.mcp_waiting': 'MCP サーバーの起動を待っています（起動するか失敗した時点で続行します）...',
  'print.denied':
    '-p は承認を求められないため、{count} 件の操作を拒否しました。許可するには --approval auto-edit か full-auto を使ってください。',

  'print.token_env_refused':
    'FRAPTO_RELAY_TOKEN が拒否されました。Relay が新しいトークンで再起動された場合は、新しいトークンで frapto を起動し直してください（環境変数のトークンは実行中に更新できません）。',

  // ---- /undo
  'undo.disabled':
    'このセッションには undo がありません（--no-session で起動したか、ジャーナルを開けませんでした）。',
  'undo.nothing': '元に戻すものがありません。',
  'undo.turn_in_progress': 'ターン {turn} がまだ実行中です。終わってからもう一度試してください。',
  'undo.done': 'ターン {turn} を元に戻しました。',
  'undo.partial': 'ターン {turn} は一部しか元に戻せませんでした。',
  'undo.restored': '復元しました: {path}',
  'undo.removed': '削除しました: {path}',
  'undo.unchanged': 'すでに元の状態です: {path}',
  'undo.conflict': '戻せませんでした: {path}（{reason}）',
  'undo.reason.modified_after': 'エージェントが書いた後に変更されています',
  'undo.reason.missing': 'ファイルがありません',
  'undo.reason.unsafe_path': 'このパスは許可されていません',
  'undo.reason.needs_confirmation': '確認が必要です',
  'undo.reason.backup_unusable': '保存したコピーが使えません',
  'undo.reason.io_error': 'ファイルシステムが拒否しました',
  'undo.history_kept':
    'ファイルは元に戻りましたが、セッションファイルから会話を読み込み直せませんでした。モデルにはまだターン {turn} が見えている可能性があります。気になる場合は新しいセッションを始めてください。',
  'undo.history_effects':
    'ターン {turn} は会話に残したままです。コマンドが実行された、またはプロジェクト外のファイルが残ったため、そのターンの結果はまだ有効で、モデルもそれを把握しています。戻せるファイルは戻しました。',
  'undo.shell_ran': 'このターンでシェルコマンドが実行されました。その結果は元に戻りません。',
  'undo.outside': 'プロジェクト外: {path}（{status}）',
  'undo.outside_left': 'そのまま残しました',
  'undo.outside_restored': '復元しました',
  'undo.outside_removed': '削除しました',
  'undo.outside_unchanged': 'すでに元の状態です',

  // ---- 対話モード（端末 UI）
  'usage.app_server_needs_streams':
    'frapto app-server はプロトコルのために標準入出力を必要とします。frapto コマンドから起動してください。',
  'usage.tui_needs_terminal': '対話モードには端末が必要です。`frapto -p` を使ってください。',
  'tui.welcome': 'frapto {version}   作業先: {cwd}',
  'tui.hint': '変更内容を入力するか /help と入力。Enter で送信、\\ のあとの Enter で改行。',
  'tui.session': 'セッション {id}',
  'tui.resumed': 'セッション {id} を再開しました（{messages} 件のメッセージ）。',
  'tui.new_session':
    '新しいセッション {id} を始めました。前のセッションは残っており、/resume で再開できます。',
  'tui.new_session_none': '新しい会話を始めました。このモードでは何も保存されません。',
  'tui.state.running': '実行中',
  'tui.state.waiting': '待機中',
  'tui.state.done': '完了',
  'tui.state.failed': '失敗',
  'tui.state.declined': '拒否',
  'tui.state.blocked': '禁止',
  'tui.queued': '送信待ち: {text}',
  'tui.queue_full': '送信待ちのメッセージが多すぎます。ターンが終わるまでお待ちください。',
  'tui.input_truncated': 'メッセージが長すぎるため、残りを切り捨てました。',
  'tui.status.busy': 'Ctrl-C でターンを止める',
  'tui.status.ctrl_c_again': 'もう一度 Ctrl-C で終了',
  'tui.status.compacting': 'Ctrl-C で圧縮を中止します',
  'tui.status.idle': 'Enter で送信   / でコマンド   Ctrl-D で終了',
  'tui.status.queue': '送信待ち {count} 件',
  'tui.status.tokens': '{tokens} トークン',
  'tui.status.elapsed': '{seconds} 秒',
  'tui.status.estimated': '約 {tokens} トークン',
  'tui.retrying':
    '応答が途中で切れたため、もう一度要求しています（{reason}）。この行より上の文章が繰り返されることがあります。',
  'tui.stopped': '停止しました。',
  'tui.stop.max_tool_calls':
    '停止しました: 1 ターンのツール呼び出し回数の上限に達しました。続けるにはメッセージを送ってください。',
  'tui.stop.budget': '停止しました: トークンの予算に達しました。',
  'tui.error.stream_dropped': '応答の受信中に Relay との接続が切れました。',
  'tui.error.stream_idle': 'Relay からの応答が止まりました。',
  'tui.error.stream_first_byte': 'Relay が時間内に応答を始めませんでした。',
  'tui.error.stream_invalid': 'Relay から読み取れない応答が届きました。',
  'tui.error.stream_too_large': '応答が上限より大きくなりました。',
  'tui.error.stream_incomplete': '応答が完了する前に終わりました。',
  'tui.error.stream_total_timeout': '応答に許された時間を超えました。',
  'tui.error.relay_http': 'Relay がリクエストを拒否しました。',
  'tui.error.relay_network':
    'Relay に接続できません。"frapto-relay serve" で起動してから、もう一度送ってください。',
  'tui.error.session_log':
    'セッションファイルに書き込めないため、このセッションを止めます。/new で新しく始めてください。',
  'tui.error.hook_failed':
    '元に戻すためのチェックポイントを作れなかったため、ターンを開始しませんでした。',
  'tui.error.internal': '内部エラーでターンが止まりました。',
  'tui.detail.output_limit': '回答が途中で切れました: モデルが出力の上限に達しました。',
  'tui.detail.content_filter': '回答はプロバイダーのコンテンツフィルターにより差し止められました。',
  'tui.detail.tool_call_limit':
    '停止しました: 1 ターンのツール呼び出し回数の上限に達しました。続けるにはメッセージを送ってください。',
  'tui.detail.token_budget': '停止しました: トークンの予算に達しました。',
  'tui.detail.wall_clock': '停止しました: 1 ターンの時間の上限に達しました。',
  'tui.detail.context_full':
    '停止しました: 会話がモデルのコンテキストに収まらなくなりました。/compact か /new を試すか、cli.toml の [context] window_tokens を確認してください。',
  'tui.error.unknown_outcome': 'Relay がすでにリクエストを受け取っている可能性があります。',
  'tui.cmd.busy': 'ターンが終わるまで待つか、Ctrl-C で止めてから、もう一度実行してください。',
  'tui.cmd.unknown': '/{name} というコマンドはありません。一覧は /help で確認できます。',
  'tui.cmd.approval_current': '承認モード: {mode}',
  'tui.cmd.approval_usage':
    '/approval suggest、/approval auto-edit、/approval full-auto confirm のいずれかで指定してください。',
  'tui.cmd.full_auto_confirm':
    'full-auto は確認なしでコマンドを実行しファイルを編集します。有効にするには次のように入力してください: /approval full-auto confirm',
  'tui.cmd.approval_set': '承認モードを {mode} にしました。',
  'tui.cmd.route_current': 'ルート: {route}',
  'tui.cmd.route_usage':
    '/route <名前> の形で指定してください（空白なし・表示できる文字・100 文字まで）。',
  'tui.cmd.route_set': '次のターンからルートは {route} です。',
  'tui.cmd.failed': 'コマンドに失敗しました: {problem}',
  'tui.help.title': 'コマンド',
  'tui.help.help': 'この一覧を表示する',
  'tui.help.new': '新しいセッションを始める（画面はそのまま）',
  'tui.help.resume': 'このプロジェクトの以前のセッションを選ぶ',
  'tui.help.undo': '直前のターンのファイル変更を元に戻す（シェルコマンドは戻せません）',
  'tui.help.approval': '操作の前に確認する条件を表示・設定する',
  'tui.help.route': 'Relay のルートを表示・設定する',
  'tui.help.status': 'セッション・ルート・設定を表示する',
  'tui.help.trust': 'このプロジェクトが信頼を求めている内容を確認して決める',
  'tui.help.exit': '終了する（空の入力で Ctrl-D でも終了）',
  'tui.help.keys':
    'Enter: 送信   行末の \\ + Enter: 改行   上下: 以前のメッセージ   Ctrl-C: 停止、もう一度で終了',
  'tui.help.compact': 'これまでの会話を要約して余裕をつくる（残したい内容を続けて書けます）',
  'tui.compact.started': '圧縮しています...',
  'tui.compact.done': '圧縮しました {before} {arrow} {after} トークン',
  'tui.compact.elided': '古いツール結果を切り詰めました {before} {arrow} {after} トークン',
  'tui.compact.failed_continued': '圧縮に失敗しました ({code}): 続行します',
  'tui.compact.failed_elided': '圧縮に失敗しました ({code}): 代わりに古いツール結果を切り詰めます',
  'tui.compact.failed_stopped': '圧縮に失敗しました ({code}): ターンを止めました',
  'tui.compact.nothing': '圧縮するものはまだありません: 会話がまだ短いためです',
  'tui.compact.aborted': '圧縮を中止しました: 会話は変わっていません',
  'tui.compact.focus_cut': '残したい内容は {max} 文字に切り詰めました。',
  'tui.status.context': 'コンテキスト: 約 {used} / {window} トークン ({percent}%)',
  'tui.status.window_default':
    'ウィンドウは組み込みの既定値です。cli.toml の [context] window_tokens をモデルの実際のコンテキスト長に合わせてください。',
  'tui.status.compactions': 'このセッションの要約回数: {count}',
  'tui.status.elisions': '切り詰めた古いツール結果 (セッションには保存されません): {count}',
  'tui.status.auto_off': '自動圧縮はオフです ([context] auto_compact)。/compact は使えます。',
  'tui.status.session': 'セッション: {id}',
  'tui.status.no_session': 'セッション: なし（何も保存されません）',
  'tui.status.mode': '承認: {mode}   ルート: {route}',
  'tui.status.undo_on': '元に戻す: 使えます',
  'tui.status.undo_off': '元に戻す: このセッションでは使えません',
  'tui.status.project_trusted': 'プロジェクト設定: 信頼済み',
  'tui.status.project_untrusted':
    'プロジェクト設定: 未信頼（プロジェクトの許可ルールは無視されます）',
  'tui.status.tainted': '自動承認は停止中です: 会話に外部からの出力が含まれています。',
  'tui.approval.title': '承認が必要です',
  'tui.approval.allow_once': '今回だけ許可',
  'tui.approval.deny': '拒否',
  'tui.approval.always': '常に許可',
  'tui.approval.hazards':
    'この操作には非表示文字または制御文字が {count} 個含まれています（エスケープして表示）',
  'tui.approval.non_ascii':
    'ASCII 以外の文字が {count} 個含まれています。意図した文字か確認してください',
  'tui.approval.incomplete': 'プレビューが不完全なため、この操作は記憶できません。',
  'tui.approval.more': '表示していない行があと {count} 行あります',
  'tui.approval.hidden_lines': '... {count} 行を省略 ...',
  'tui.approval.truncated':
    '一部だけを表示しています。そのため「いつも許可」はできません。v で全体を読めます。',
  'tui.approval.view_full': '全体を見る',
  'tui.approval.view_back': '確認に戻る',
  'tui.approval.scroll': '↑↓ PgUp/PgDn Home/End でスクロール',
  'tui.approval.position': '{from}-{to} 行目 / 全 {total} 行',
  'tui.approval.sr_view': 'v を押すと全体を読めます。',
  'tui.speaker.you': 'あなた:',
  'tui.speaker.assistant': 'アシスタント:',
  'tui.trust.none': 'このプロジェクトに、信頼を待っているものはありません。',
  'tui.trust.title': 'このプロジェクトを信頼しますか?',
  'tui.trust.project': '次の許可ルールが、確認なしで適用されます (.frapto/permissions.toml):',
  'tui.trust.instructions': '次のファイルが、指示としてモデルに送られます:',
  'tui.trust.file': '{label}   {bytes} バイト',
  'tui.trust.file_cut': '{label}   {bytes} バイト (先頭だけを読み込みました)',
  'tui.trust.hidden':
    'このファイルに、隠れた文字か制御文字が {count} 個あります (エスケープして表示)',
  'tui.trust.digest':
    '信頼はこの内容そのものに対するものです (sha256 {digest}...)。変わるとまた確認します。',
  'tui.trust.yes': '信頼する',
  'tui.trust.no': '信頼しない',
  'tui.trust.read_all': '先に全体を読んでください。v を押して、最後までスクロールします。',
  'tui.trust.sr': 'このプロジェクトを信頼しますか? y を押さない限り、何も信頼しません。',
  'tui.trust.sr_keys': '信頼するには y、信頼しないままにするには n を押してください。',
  'tui.trust.done':
    '信頼しました。プロジェクトの設定を有効にして、セッションを開き直しました (会話は残っています)。',
  'tui.trust.declined': '信頼しませんでした。何も記録していません。',
  'tui.approval.sr': '承認が必要です。{tool}。',
  'tui.approval.sr_keys_always':
    '今回だけ許可するには y、拒否するには n、常に許可するには a を押してください。',
  'tui.approval.sr_keys': '今回だけ許可するには y、拒否するには n を押してください。',
  'tui.approval.denied': '{tool} を拒否しました。',
  'tui.undo.confirm':
    '{path} は保護対象のファイルです（{flags}）。復元しますか？ y: はい   n: いいえ（Enter はいいえ）',
  'tui.undo.outside':
    '{path} はプロジェクトの外にあります（{flags}）。復元しますか？ y: はい   n: いいえ（Enter はいいえ）',
  'tui.undo.running': '直前のターンを元に戻しています ...',
  'tui.picker.title': 'このプロジェクトの以前のセッション',
  'tui.picker.empty': '再開できる以前のセッションはありません。',
  'tui.picker.keys': '上下: 選択   Enter: 再開   Esc: キャンセル',
  'tui.picker.no_preview': '（メッセージなし）',
  'tui.notice.error': 'エラー',
  'tui.notice.warn': '警告',
  'tui.partial': '応答はここで途切れました。',
  'tui.bye': '終了します。',

  // ---- --help
  'help.text': [
    'frapto {version} - Frapto の Relay につながるターミナルのコーディングエージェント',
    '',
    '使い方:',
    '  frapto                          対話モード',
    '  frapto -p <プロンプト>          1 回だけ実行して答えを表示',
    '  frapto exec <プロンプト>        -p と同じ',
    '  echo <プロンプト> | frapto -p   標準入力からプロンプトを読む（1 MiB まで）',
    '  frapto resume [id]              セッションを再開（既定: このプロジェクトの最新）',
    '  frapto app-server               標準入出力でデスクトップのクライアントに応答（JSON-RPC）',
    '      [--max-sessions <1-8>] [--approval-timeout <10-3600 秒>] [--parent-pid <pid>]',
    '',
    'オプション:',
    '  -p, --print                     非対話モード',
    '      --output-format <text|json> -p の出力形式（既定: text）',
    '      --approval <mode>           suggest | auto-edit | full-auto（既定: suggest）',
    '      --route <name>              使う Relay のルート（既定: frapto/auto）',
    '      --cwd <dir>                 プロジェクトのディレクトリ（既定: 現在のディレクトリ）',
    '      --resume [id], --continue   最新または指定のセッションを再開',
    '      --max-tool-calls <n>        1 ターンのツール呼び出し数（1 から 50）',
    '      --no-session                何も保存しない（/undo も使えない）',
    '      --verbose                   Relay とツールの詳細を標準エラーに出す',
    '      --debug                     エラーの詳細を表示（秘密は隠れたまま）',
    '  -v, --version                   バージョンを表示',
    '  -h, --help                      このヘルプを表示',
    '',
    '-p では承認が必要な操作は拒否され、モデルにもそう伝わります。',
    '答えは標準出力へ、警告とエラーは標準エラーへ出ます。',
    '',
    'Relay のトークンはオプションでは受け取りません。relay.json（FRAPTO_HOME）か、',
    '環境変数 FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN から読みます。設定: <設定フォルダー>/cli.toml。言語: FRAPTO_LANG=ja|en。',
    '',
    '終了コード:',
    '    0  完了',
    '    1  実行に失敗（プロバイダーのコンテンツフィルターで回答が差し止められた場合も含む）',
    '    2  コマンドライン・cli.toml・permissions.toml・ディレクトリ設定が正しくない（何も実行していない）',
    '    3  使える Relay がない（frapto-relay serve で起動）、または途中で落ちた',
    '    4  上限（ツール呼び出し・トークン・時間・モデルの出力上限・コンテキストウィンドウ）で停止',
    '  130  中断（Ctrl-C）。SIGTERM は 143、SIGHUP は 129',
  ].join('\n'),
};
