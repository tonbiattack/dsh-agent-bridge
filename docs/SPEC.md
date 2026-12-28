# DSH Agent Bridge — MVP仕様書

## 目的
MuseなどのクラウドAIから、自宅PC上のDeepSeek Harness (DSH) に自然言語で作業を委任し、結果を受け取り、追加指示できるようにする。人間による中継を減らす。Muse専用にはしない。

## 構成
外部AI → HTTPS (Tailscale Serve / tailnet限定) → Bridge REST API → DSH adapter → DSH session。
BridgeはWindows上で常駐し、DSHの既存セッション・ワークスペースを利用する。UIなし。MVPは単一PC、単一ユーザー。Node.js/TypeScriptを暫定候補とし、DSHの公式インターフェース調査後に決定する。DSH APIの存在・仕様およびMuseからの到達性は未検証。

## Phase 0: 疎通
Museからtailnet内HTTPSへのアクセス、認証ヘッダー送信、JSON取得を確認。DSHの公式SDK/CLI/プラグイン/RPCを調査し、一覧・新規セッション・追加指示・結果・停止の実動作を検証。利用バージョン・根拠・制約をdocsに記録。非公開API利用はadapterに隔離。接続不可の場合は認証済みの外向きポーリング方式を別途検討し、Funnelでの公開を既定にしない。

## API v1
以下はBridge独自の契約でありDSH公式APIではない。
| Method | Path | 概要 |
|---|---|---|
| GET | /healthz | 稼働確認（機密情報なし） |
| GET | /v1/capabilities | 対応操作・バージョン |
| GET | /v1/workspaces | 許可済みworkspaceの一覧（ID・表示名） |
| GET | /v1/sessions?workspace_id=... | セッション一覧 |
| POST | /v1/tasks | 新規セッションで実行 |
| POST | /v1/sessions/{id}/tasks | 既存セッションへ追加指示 |
| GET | /v1/tasks/{id} | 状態・結果・エラー |
| GET | /v1/tasks/{id}/events?after=... | カーソル付きイベント取得 |
| POST | /v1/tasks/{id}/cancel | 停止要求 |

POST body例: {"workspace_id":"demo","cwd":"dsh-agent-bridge","prompt":"テストを実行して結果を報告","client_request_id":"unique-id"}。`cwd` は省略可の相対ディレクトリで、許可ワークスペース配下のみ許可し脱出を拒否する。同じ workspace と `cwd` のタスクは直近のブリッジセッションを再利用して継続する。既存セッションでは workspace をセッションから解決。任意のローカルパスやシェルコマンドの直接実行APIは提供しない。
受付は202 + task_id、session_id（未確定ならnull）。GETにはstatus, created_at, updated_at, session_id, result_summary, error, last_event_idを含める。エラーはcode/message/retryable。400/401/403/404/409/429/503を使い分ける。OpenAPI 3.1を実装と同期する。

## 状態・永続化
queued → running → succeeded / failed / cancelled。waiting_for_input、cancel_requested、interruptedを明示する。完了はDSHの信頼できる終了イベントによって判定し、無通信のみで成功扱いしない。停止要求と停止完了を区別。DSHが停止非対応ならcapabilitiesで明示する。
SQLite等のローカル永続化でtask/session対応、イベント、冪等キーを保持。同一client_request_idと同一内容は既存taskを返し、異なる内容は409。セッションごとに同時実行1件、全体上限は設定可能。再起動後はDSH状態と照合し、不明な実行を自動再送しない。イベントは単調増加IDで再取得可能。

## 安全性
loopback bindを既定としTailscale Serve経由のみ公開、Funnel無効。tailnet ACLに加えて認証必須（高エントロピーのBearer token、環境変数等から読み込み、ローテーション可能）。読み取り/実行/停止スコープとworkspace allowlist、最小権限のOSユーザー。パスの正規化・シンボリックリンク/ジャンクションを考慮。DSHのsandbox・承認設定を迂回せず、危険な操作は既存ポリシーに従う。認証情報や機密出力をログに残さない。出力・リクエストサイズ、レート、保持期間を制限。外部AIに返すログは必要な範囲のみ。取得した第三者コンテンツを権限拡大の根拠としない。ローカル停止手段を設ける。

## 運用
Windows起動時の常駐、設定サンプル、起動/停止・疎通確認手順、診断ログ、バックアップと削除手順。DSH未起動時は明確な503またはキュー待機（設定で明示）。モデル選定・自動切替はDSH側に委ねる。既定の provider/model は `adapter.provider` / `adapter.model` で切り替え可能とし、ルートごとの既定モデル・旧名エイリアスは `adapter.routes` で設定する。`capabilities` は実際の既定ルートを返す。

## MVP完了条件
- 外部AIから許可済みworkspaceを列挙し、新規セッションへ指示、結果取得、同一セッションへの追加指示まで成功。
- 無効token・許可外workspace・重複送信・DSH停止・Bridge再起動・キャンセルを検証。
- モックadapterでCIが動作し、実機E2E手順を再現可能にする。
- 外部到達性が未確認の場合はローカルE2Eと実際のMuse接続を区別して報告する。
- README、OpenAPI、設定例、セキュリティ注意事項を整備。

## 対象外
独自のAIモデル呼び出し、汎用シェル公開、GUI、有料中継サービス必須化、複数ユーザー管理、承認の自動回避。MCP・複数PC・通知はMVP後。
