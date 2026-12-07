# DSH Agent Bridge

クラウド側の AI（Muse など）から、自宅 PC 上の DeepSeek Harness（DSH）へ
**自然言語の作業を委任**するための、Windows 常駐 REST ブリッジです。

- 外部 AI → HTTPS（Tailscale Serve、tailnet 内のみ）→ Bridge → DSH SDK（stdio JSON-RPC）
- 返ってきた結果を外部 AI が読み、同じセッションへ追加指示を出せる
- **シェル実行 API でも汎用ファイル操作 API でもない**。許可したワークスペースで
  DSH セッションを開始・継続するだけ

仕様: [`docs/SPEC.md`](docs/SPEC.md) / SDK 調査: [`docs/RESEARCH.md`](docs/RESEARCH.md) /
API: [`openapi/openapi.yaml`](openapi/openapi.yaml) / 運用手順: [`docs/OPERATIONS.md`](docs/OPERATIONS.md)

## 必要環境

| 項目 | 要件 |
| --- | --- |
| OS | Windows 10/11 |
| Node.js | 24 以上（型ストリッピングと `node:sqlite` を使用。ビルド不要） |
| DSH | `dsh` コマンドが解決でき、`sdk` プロファイルが使えること |
| 認証情報 | DSH の資格情報ストア（`~/.dsh/.credentials.yaml`）に provider のキーがあること |
| ネットワーク | Tailscale（Serve で HTTPS 公開。Funnel は使わない） |

このブリッジは DSH の **sdk プロファイル**を起動します。既定ルートは `opencode-go`
（OpenCode Go サブスク）で、`commandcode` も使えます。sdk プロファイルへ provider
プラグインを入れておいてください（初回のみ）:

```powershell
dsh plugin --profile sdk add "@sagmans/dsh-provider-extra@0.8.1"          # opencode-go
dsh plugin --profile sdk add "@mars-sea/dsh-commandcode-provider@0.18.0"  # commandcode
```

`llm-pi-ai` の設定だけではルートが登録されません。`dsh --profile sdk --dump-config`
で `llm-commandcode` / `dsh-provider-extra` が見えることを確認してください。

## クイックスタート

```powershell
npm install
Copy-Item config.example.json config.json
# config.json の workspaces[].path を実在するディレクトリへ変更する

# トークンを作る（表示された値を環境変数へ）
npm run token
$env:DSH_BRIDGE_TOKEN = "<表示されたトークン>"

npm run doctor          # 設定・ワークスペース・DSH 起動・既定 provider を確認
npm start               # http://127.0.0.1:8787
```

`config.json` は `.gitignore` 済みです。トークンは**設定ファイルへ直接書かず**、
`tokenEnv` で環境変数から渡してください。

### 動作確認

```powershell
curl.exe http://127.0.0.1:8787/healthz
curl.exe -H "Authorization: Bearer $env:DSH_BRIDGE_TOKEN" http://127.0.0.1:8787/v1/capabilities
curl.exe -H "Authorization: Bearer $env:DSH_BRIDGE_TOKEN" http://127.0.0.1:8787/v1/workspaces
```

## 外部 AI（Muse）からの使い方

### 1. ワークスペースを確認

```http
GET /v1/workspaces
Authorization: Bearer <token>
```

### 2. 新しいセッションでタスクを作る

```http
POST /v1/tasks
Content-Type: application/json
Authorization: Bearer <token>

{
  "workspace_id": "demo",
  "prompt": "README の誤字を修正して、変更点を要約して",
  "client_request_id": "muse-20261207-001"
}
```

`202 Accepted`:

```json
{
  "task_id": "task_...",
  "session_id": "session-...",
  "status": "queued",
  "replayed": false,
  "task": { "...": "..." }
}
```

`provider` / `model` を任意で付けると、そのタスクだけ別ルートにできます
（例: `"provider": "commandcode", "model": "stealth/glyph-cluster:free"`）。
省略すると `config.json` の `adapter.provider` / `adapter.model` を使います。
同じ `client_request_id` で再送するときは `provider` / `model` も同じ値にしてください
（違う値は `409 idempotency_conflict`）。

### 3. 状態と結果を読む

```http
GET /v1/tasks/{task_id}
```

`status` が `succeeded` / `failed` / `cancelled` / `interrupted` になったら終了。
`succeeded` のとき `result_summary` に最終応答が入る。`error` は
`{code, message, retryable}`。

### 4. 同じセッションへ追加指示

```http
POST /v1/sessions/{session_id}/tasks
Content-Type: application/json

{ "prompt": "次にテストを追加して" }
```

セッションには同時に 1 タスクだけ実行できます。実行中に送ると `409 session_busy`
（`details.active_task_id` 付き）です。

### 5. 途中経過を追う（任意）

```http
GET /v1/tasks/{task_id}/events?after=0&limit=50
```

`after` に前回の `next_after` を渡してポーリングします。イベント ID はタスク内で単調増加します。

### 6. 中止する

```http
POST /v1/tasks/{task_id}/cancel
```

- 待機中: 即座に `cancelled`
- 実行中: `cancel_requested` → アダプタ停止後 `cancelled`

**DSH SDK にターン単位のキャンセル API はありません。** 実行中のターンは SDK プロセスを
終了して止め、セッションは永続化されているため次の指示で再開します
（`docs/RESEARCH.md` 参照）。

## API 一覧

| メソッド | パス | スコープ | 説明 |
| --- | --- | --- | --- |
| GET | `/healthz` | 不要 | 死活確認 |
| GET | `/v1/capabilities` | read | 機能・制限の説明 |
| GET | `/v1/workspaces` | read | 許可ワークスペース |
| GET | `/v1/sessions?workspace_id=` | read | セッション一覧 |
| POST | `/v1/tasks` | execute | 新規セッションでタスク作成 |
| POST | `/v1/sessions/{id}/tasks` | execute | 既存セッションへ追加指示 |
| GET | `/v1/tasks/{id}` | read | 状態・結果 |
| GET | `/v1/tasks/{id}/events` | read | イベント（カーソル） |
| POST | `/v1/tasks/{id}/cancel` | cancel | 中止要求 |

エラーは `{"error":{"code","message","retryable","details?","request_id"}}`。
主なコード: `unauthorized` / `forbidden` / `workspace_denied` / `not_found` /
`session_busy` / `idempotency_conflict` / `queue_full` / `rate_limited` /
`turn_timeout` / `dsh_exited`。

### 冪等性

`client_request_id`（`[A-Za-z0-9._:-]{1,128}`）を付けると、再送しても二重実行しません。

- 同じ ID + 同じ内容 → 既存タスクを `200` で返す（`replayed: true`）
- 同じ ID + 違う内容 → `409 idempotency_conflict`

## セキュリティ

- 既定で `127.0.0.1` にのみ bind。外部公開は Tailscale Serve 経由の HTTPS に限定する。
- **Funnel を有効にしない**（tailnet 外へ公開される）。
- トークンは 32 バイト以上の高エントロピー。`read` / `execute` / `cancel` を分離できる。
- ワークスペースは allowlist のみ。パスは `realpath` で正規化し、シンボリックリンク／
  ジャンクション経由の脱出を防ぐ。
- DSH のサンドボックス・承認設定をバイパスしない。承認要求は自動で拒否する。
- ログと API 応答から Bearer / API キー様の文字列を伏せる。

### Tailscale Serve の例

```powershell
# 専用ポート（8443）で公開する。既存の :443 を別サービスが使っていても衝突しない
tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status
tailscale funnel status     # off であること
```

公開 URL は `https://<ホスト名>.<tailnet>.ts.net:8443` になります。
`--https=443` を使う場合は、そのノードの `/` が Bridge 専用であることを確認してください（既存の Serve 設定を上書きします）。

tailnet ACL で、許可した端末・ユーザーだけがこのノードの 8443 に到達できるようにします。

### Muse から接続する例

```powershell
$base = "https://<ホスト名>.<tailnet>.ts.net:8443"
$token = "<生成したトークン>"
Invoke-RestMethod "$base/healthz"
Invoke-RestMethod "$base/v1/workspaces" -Headers @{ Authorization = "Bearer $token" }
```

Muse 側は、この base URL とトークンを環境変数などで保持し、`POST /v1/tasks` → `GET /v1/tasks/{id}` の順で呼び出します。

### トークンのローテーション

1. 新しいトークンを `npm run token` で作成
2. `config.json` の `auth.tokens` を新しい `tokenEnv` に差し替え（または環境変数を更新）
3. ブリッジを再起動
4. 外部 AI 側の設定を更新

## 設定

`config.example.json` を参照。主なキー:

| キー | 説明 |
| --- | --- |
| `server.host` / `port` | 待受（既定 `127.0.0.1:8787`） |
| `server.maxBodyBytes` | リクエスト上限（既定 256 KiB） |
| `auth.tokens[]` | `tokenEnv` / `tokenSha256` / `token` のいずれか + `scopes` |
| `workspaces[]` | `id`、`path`、`allowed`。`id` は API で使う |
| `adapter.kind` | `real`（DSH SDK）または `mock`（テスト用） |
| `adapter.provider` / `model` | DSH の既定モデル（既定 `opencode-go` / `deepseek-v4.1-flash`） |
| `adapter.dsh.command` | `dsh` の解決に失敗する場合に `node ...\lib\bin.js` を指定 |
| `adapter.dsh.patch` | DSH プロファイルへ当てるパッチ（資格情報有効化など） |
| `limits.*` | 同時実行数・キュー長・プロンプト長・イベント保持数 |
| `store.path` | SQLite ファイル（既定 `./data/bridge.sqlite`） |

## テスト

```powershell
npm run check     # 型チェック + モックアダプタの単体・API テスト
```

実際の DSH に対する E2E（任意。既定は `opencode-go`）:

```powershell
$env:DSH_BRIDGE_REAL_E2E = "1"
npm run test:real

# ルートを変える場合
$env:DSH_BRIDGE_REAL_PROVIDER = "commandcode"
$env:DSH_BRIDGE_REAL_MODEL = "stealth/glyph-cluster:free"
npm run test:real
```

E2E は「起動 → initialize → プロンプト → `turn/end` まで」を検証し、
モデルの最終応答が返ることを確認します。provider プラグインや資格情報が無い場合は
`MISSING_CREDENTIAL` などの**失敗として返る**ことを確認してください（成功扱いにしない）。

## 制限と既知の事項

- 実行中のターンのキャンセルは SDK プロセス終了で行う（プロトコルに専用 API が無い）。
- 承認要求は自動で拒否する。対話的な承認が必要な作業は現状実行できない。
- ブリッジ再起動時、実行中だったタスクは `interrupted` になる。**自動再送はしない**
  （二重実行を避けるため）。外部 AI が状況を見て再指示する。
- トークンストリーミングはしない。進捗はイベント API で取得する。
- マルチユーザー・課金リレー・MCP・複数 PC は対象外（Issue #7 で判断）。

## ライセンス

MIT。詳細は [`LICENSE`](LICENSE)。
