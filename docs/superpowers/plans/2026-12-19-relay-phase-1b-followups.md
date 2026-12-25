# Relay Phase 1b — 判断事項と持ち越し項目

実装中の判断と、Phase 1b で持ち越した軽微な指摘。出典: 実装台帳と最終レビュー。

## 最終修正ウェーブで対応済み

- [x] `/v1/chat/completions` の content_filter を 400(上流メッセージ付き)で返す(`/v1/messages` と同じ)。
- [x] doctor の `checkProviderKeys` がヘッダーの秘密参照を解決してから ListModels を呼ぶ。失敗時は値を出さず「a header secret could not be resolved」。
- [x] モデル同期の失敗メッセージ: ctx エラーのみ「model sync was interrupted」、それ以外(flight の panic など)は「model sync failed」。
- [x] ルーターが UpstreamError 以外のアダプターエラーの `err.Error()` を保存しない(固定文字列)。
- [x] カタログの前方一致は残りが空か `-` / `@` で始まる場合のみ(`gpt-4o` は `gpt-4` に一致しない)。
- [x] quota 429 が通常 429 のバックオフを増やさない回帰テスト。
- [x] anthropic アダプターの並列ツール無効化で tool_choice の Unmarshal エラーを検査。

## 持ち越し項目

### Task 1(エラー分類)

- authTerms が「account」を含む content-filter の 403 を認証エラーと誤分類する可能性。

### Task 2(OpenAI 互換変換)

- tool メッセージ内の画像が捨てられる。

### Task 3(Gemini アダプター)

- ストリームが最初の finishReason で止まる。
- data: 以外の画像 URL を拒否する。
- 型リストの anyOf が明示的な anyOf を上書きする。
- responseId が無いとき、ストリームの seed が非ストリームと異なる。

### Task 4(ルーター・ヘルス)

- bad_request / content_filter / deadline でのオーナー終了のルーターテストが無い。
- 強制失敗が、期限切れの open サーキットを再オープンしなくなった。
- Snapshot の map が増え続ける。

### Task 5(ストア)

- ListRequests が N+1 クエリ。
- prune が Background ctx を使う。
- 24 時間ティッカーが未テスト。

### Task 6(カタログ・同期・コスト)

- カタログに 2026 年のフラッグシップモデル系列が無い。
- UseRecorder 経路が未テスト。
- 削除されたプロバイダーのモデルが prune されない。
- コストがルーティング時のスナップショットではなく現在の設定を使う。
- 同期が 401 でキーをローテーションしない。

### Task 7(Anthropic / `/v1/messages`)

- thinking のリクエスト設定がマッピングされない。
- `/v1/messages/count_tokens` を提供していない。
- include_usage がすべての openai-compat 上流に転送される(プロバイダー単位の無効化を検討)。

### Task 9(CLI)

- `logs -f`、実際の spawn、dry-run でない service install のテストが無い。
- 編集のたびに .bak が上書きされる。

### Task 10(インストーラー・リリース)

- FRAPTO_INSTALL_DIR に絶対パスを必須にする。
- quickstart で Claude Code 向けの small/fast モデル環境変数に触れる。
- ダウンロード失敗のテストが無い。
- 最初の本番タグで cosign をエンドツーエンドで検証する(リリースチェックリスト)。

## 未実施

- 実プロバイダーキー(Groq、Gemini、Anthropic)による手動受け入れテスト。

## 性能（docs/perf.md）

- 100 本同時の一斉送信で、追加レイテンシ p50 が約 6.7ms（目標 2ms）。この値は共有 4 vCPU で測った。候補: リクエスト記録の一括 INSERT、ストリーム中の割り当て削減、専用マシンでの `FRAPTO_PERF_STRICT=1` 測定。
