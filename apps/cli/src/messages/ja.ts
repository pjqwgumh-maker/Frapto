// SPDX-License-Identifier: Apache-2.0
//
// en.ts の日本語版。キーとプレースホルダー（{name}）は en.ts と完全に一致させる（messages.test.ts が検査する）。
import type { en } from './en.ts';

export const ja: Record<keyof typeof en, string> = {
  // ---- コマンドライン
  'usage.hint': '使い方は "frapto --help" で確認できます。',
  'usage.tui_unavailable':
    '対話モードはまだ使えません。1 回だけ実行するには "frapto -p <プロンプト>" を使ってください。',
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

  // ---- cli.toml
  'config.syntax': 'cli.toml が正しい TOML ではありません（{line} 行目、{column} 桁目）',
  'config.unknown_key': 'cli.toml: 不明な設定 "{key}" があります',
  'config.unknown_key_plain': 'cli.toml: 不明な設定があります（名前は表示しません）',
  'config.secret_key':
    '秘密は cli.toml に書けません。Relay のトークンは relay.json か、環境変数 FRAPTO_RELAY_URL と FRAPTO_RELAY_TOKEN から読みます。',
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
  'warn.home_root':
    '作業ディレクトリがホームディレクトリか、それを含んでいます。秘密を含むファイルがあるかもしれません。プロジェクトのディレクトリで frapto を起動してください。',
  'warn.project_allow_ignored':
    '.frapto/permissions.toml の許可ルール {count} 件を無視します。このプロジェクトはまだ信頼されていません（-p では信頼を記録できません）。',
  'warn.rules_problem': '権限ルール: {problem}',
  'warn.session_problem': 'セッション: {problem}',
  'warn.env_relay':
    'Relay は FRAPTO_RELAY_URL から取得され、このマシン上にありません。プロンプトとファイルの内容が {host} に送られます',
  'warn.instructions_untrusted':
    'このプロジェクトの指示（FRAPTO.md / AGENTS.md）は、まだ信頼されていないため使いません。',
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
  'print.stop.length': '回答が途中で切れました: モデルが出力の上限に達しました',
  'print.stop.content_filter': '回答はプロバイダーのコンテンツフィルターにより差し止められました',
  'print.stop.error': '停止: リクエストが失敗しました',
  'print.stop.aborted': '停止: 中断されました',
  'print.denied':
    '-p は承認を求められないため、{count} 件の操作を拒否しました。許可するには --approval auto-edit か full-auto を使ってください。',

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
  'undo.shell_ran': 'このターンでシェルコマンドが実行されました。その結果は元に戻りません。',
  'undo.outside': 'プロジェクト外: {path}（{status}）',
  'undo.outside_left': 'そのまま残しました',
  'undo.outside_restored': '復元しました',
  'undo.outside_removed': '削除しました',
  'undo.outside_unchanged': 'すでに元の状態です',

  // ---- --help
  'help.text': [
    'frapto {version} - Frapto の Relay につながるターミナルのコーディングエージェント',
    '',
    '使い方:',
    '  frapto                          対話モード（まだ使えません）',
    '  frapto -p <プロンプト>          1 回だけ実行して答えを表示',
    '  frapto exec <プロンプト>        -p と同じ',
    '  echo <プロンプト> | frapto -p   標準入力からプロンプトを読む（1 MiB まで）',
    '  frapto resume [id]              セッションを再開（既定: このプロジェクトの最新）',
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
    '    4  上限（ツール呼び出し・トークン・時間・モデルの出力上限）で停止',
    '  130  中断（Ctrl-C）。SIGTERM は 143、SIGHUP は 129',
  ].join('\n'),
};
