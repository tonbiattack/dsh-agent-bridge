# 設計上の決定（Decision Log）

MVP 時点の判断と理由。変更するときは日付と理由を追記する。

## 実装言語: TypeScript / Node.js 24+（ビルドなし）

- Node 24 以降は型ストリッピングで `.ts` を直接実行でき、`node:sqlite` / `node:test` /
  Web Crypto が標準搭載。依存を開発時のみに抑え、Windows での配布・更新を単純にする。
- Rust/Go も候補だったが、DSH が Node 製で SDK が stdio JSON-RPC のため、
  同一プロセスモデルで扱える Node の利点が大きい。
- 代替: ビルド成果物を配る構成は、更新時の二重管理と署名の手間が増えるため見送り。

## DSH との接続: 公式 SDK（stdio JSON-RPC）をアダプタで隔離

- `dsh --profile sdk` を子プロセスで起動し、`initialize` / `session/prompt` /
  `session/resume` / `shutdown` を使う（`docs/RESEARCH.md`）。
- 非公式 HTTP API の逆解析はしない。プロトコル差分は `src/adapters/dsh-sdk.ts` に閉じ込め、
  `DshAdapter` インターフェース越しに REST 層から分離する。
- 1 タスク = 1 SDK プロセス。理由: プロトコルに turn 単位のキャンセルが無く、
  プロセス終了が唯一の確実な停止手段。複数セッションを 1 プロセスで共有すると
  1 タスクの中止が他へ波及する。
- セッション継続は `session/resume`。プロセスを分けても DSH の永続ストアから復元できる。

## 完了判定: `turn/end` のみ

- `session/prompt` の戻り値は受理（enqueue）であって完了ではない。
- `turn/end.reason.kind` が `completed` / `max-tokens` のときだけ成功。
  `error` / `blocked` は失敗、`aborted` はキャンセル。
- 無出力・沈黙・タイムアウトを成功にしない。タイムアウトはプロセス終了＋`turn_timeout`。
- `session/query.completed` はコマンド実行時のみ来るため、通常プロンプトの完了判定に使わない。

## キャンセル: プロセス終了 + 次回 resume

- 待機中は DB 上で `cancelled` にし、実行しない。
- 実行中は `cancel_requested` とし、SDK プロセスを終了して `cancelled` を記録する。
- ターン途中の部分応答は破棄する（DSH 側のロールバック／修復に委ねる）。
- API の `capabilities.features.cancel` は true だが、意味は「実行中ターンを止める」であり
  「協調的な中断」ではない。README と仕様に明記する。

## 承認要求: 自動拒否

- GUI の無い常駐プロセスでは承認者を特定できないため、`approval/request` は
  `rejected` を返し、イベントに記録する。
- DSH のサンドボックス・承認を迂回しないという仕様に合わせる。
- 将来 `waiting_for_input` を実装する場合も、外部 AI が承認者になるのではなく
  人間の明示操作（ローカル UI 等）を必要とする設計にする。

## 永続化: SQLite（`node:sqlite`）

- タスク・セッション・イベントを 1 ファイルに持つ。WAL、`BEGIN IMMEDIATE` で
  冪等性とセッション排他を原子的に扱う。
- イベントはタスク内で単調増加 ID。上限を超えた古いイベントから削除する（カーソルは維持）。
- 代替の JSON ファイルは、同時実行と再起動時の原子性を自前で作る必要があるため不採用。

## 再起動時の扱い: `interrupted`、自動再送なし

- 実行中・`cancel_requested`・`waiting_for_input` は `interrupted` にする。
- 待機中（`queued`）は再開する。
- 結果不明のタスクを自動再送すると二重実行になり得るため、外部 AI の判断に委ねる。
  新しい `client_request_id` での再指示を推奨する。

## 設定: JSON + 環境変数

- YAML パーサ依存を避けるため JSON。トークンは `tokenEnv` / `tokenSha256` / `token`。
- 平文 `token` はローカル開発用。長さ 32 文字以上を強制する。
- ワークスペースは `realpath` で正規化し、API にはパスを返さない（ID のみ）。

## モデルルート: DSH の外部 provider を使う

- ブリッジ自身はモデル API を直接叩かない。DSH の sdk プロファイルに登録された
  provider ルート（既定 `commandcode`、任意で `opencode-go` など）をそのまま使う。
- DSH の `llm-pi-ai` 設定だけではルートが登録されない。profile へ
  `@sagmans/dsh-provider-extra` / `@mars-sea/dsh-commandcode-provider` を
  `dsh plugin --profile sdk add` で入れる必要がある（資格情報は DSH のストア）。
- タスク単位で `provider` / `model` を上書きできる。Muse 側が「重い作業は
  deepseek-v4-pro、軽い作業は無料枠」のように選べる。上書き値はタスクに保存し、
  `GET /v1/tasks/{id}` で返す。冪等性の指紋にも含める。
- 既定を `deepseek-official` にしない理由: この環境では API キー未設定で
  `MISSING_CREDENTIAL` になり、実運用のルート（OpenCode Go / Command Code）と
  一致しないため。
- 既定を `opencode-go` から `commandcode`（`deepseek/deepseek-v4.1-flash`）へ
  切り替えた（Issue #16）。理由: OpenCode Go は解約済みで 403 になり、sdk プロファイル
  には Command Code プラグインとキーが既に登録済みだった。解約や乗り換え時は
  `adapter.provider` / `adapter.model` の設定変更だけで追従でき、コード変更は不要。
  ルートごとの既定モデルと旧短名エイリアスは `adapter.routes` で上書きできる
  （例: provider `commandcode` に旧名 `deepseek-v4.1-flash` を渡されても
  `deepseek/deepseek-v4.1-flash` に写像し、400 を防ぐ）。`capabilities` は解決後の
  既定 provider/model と `routes` を返す。

## プロジェクト単位の cwd とセッション再利用（Issue #16）

- タスク作成時に任意の相対 `cwd` を受け付け、許可ワークスペース配下のディレクトリを
  DSH の作業ディレクトリにできる。絶対パス・ドライブ相対・UNC・NUL・`..` 脱出・
  ワークスペース外を指すジャンクション/シンボリックリンクは拒否し、保存済み cwd も
  起動前に再検証する。これにより `C:\apps` ワークスペースで `cwd: "dsh-agent-bridge"`
  のようにリポジトリ直下の AGENTS.md 等を DSH に読ませられる。
- `POST /v1/tasks` は同じ workspace + `cwd` の直近ブリッジセッションを再利用する
  （session_id を永続化、DB の session 排他は従来どおり）。2 件目以降は同じ DSH
  セッションへ `session/resume` するため会話とプロバイダ側プロンプトキャッシュが継続する。
- 既存 DSH セッションの発見・再開（`session_discovery`）は行わない。過去に人間が使った
  セッションの履歴・キャッシュは引き継げない。これは README に明記する。キャッシュが
  実際に効いているかは provider 側の使用量表示（cached prompt tokens 等）で確認する。

## Issue #7（MCP / 完了通知）: 今回は採用しない

- **MCP ツール**: REST と同じ権限・冪等性・監査が必要で、ツール面を増やすと
  攻撃面と互換性維持コストが増える。Muse 側は HTTP ポーリングで要件を満たせるため、
  MVP では REST のみとする。将来、MCP クライアントが主要な利用形態になった時点で、
  REST の上に薄いツール層として追加する（権限・冪等性は共通化）。
- **完了通知（push）**: 送信先の認証・再送・重複・到達保証をブリッジ側で持つ必要があり、
  ポーリングで十分な現段階では複雑さに見合わない。通知が必要になったら、
  Webhook（HMAC 署名、指数バックオフ、冪等キー）として設計する。
- 判断根拠を本ファイルに記録したため、Issue #7 の完了条件（利点・決定の記録）は満たす。
