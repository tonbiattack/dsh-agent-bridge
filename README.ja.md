<div align="center">

# DSH Agent Bridge

**クラウドの AI に、自宅 PC の DeepSeek Harness へ仕事を任せる。**

Muse などの外部 AI と [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) をつなぐ、
Windows 常駐の REST ブリッジです。自然言語のタスクを渡すと、セッションと結果が返ってきます。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?logo=windows&logoColor=white)](#必要環境)
[![Tests](https://img.shields.io/badge/Tests-passing-brightgreen)](#開発)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#コントリビュート)

[English](README.md) · **日本語**

[クイックスタート](#クイックスタート) · [API](#api) · [設定](#設定) · [セキュリティ](#セキュリティ) · [ドキュメント](#ドキュメント)

</div>

---

## なぜ作ったか

クラウドの AI は計画や会話が得意ですが、手元のファイルには触れません。
DSH はローカルで実際に作業できますが、クラウドからは届きません。

DSH Agent Bridge は、その 2 つを**小さく監査しやすい HTTP 面**だけでつなぎます。

```mermaid
flowchart LR
    A["クラウド AI<br/>(Muse)"] -->|"HTTPS + Bearer<br/>(tailnet 内のみ)"| B["DSH Agent Bridge<br/>127.0.0.1:8787"]
    B -->|"stdio JSON-RPC"| C["DSH SDK ランタイム<br/>dsh --profile sdk"]
    C --> D["ワークスペース<br/>(許可制)"]
    C --> E["モデルルート<br/>commandcode（既定） / OpenCode Go"]
```

- ブリッジ自身はモデル API を呼びません。呼ぶのは DSH で、DSH に設定した provider ルートを使います。
- **シェル API でも汎用ファイル API でもありません。** 許可したワークスペースで DSH セッションを開始・継続するだけです。
- 完了判定は DSH の終端イベント（`turn/end`）だけ。無出力を成功扱いしません。

## 特徴

- **タスク API** — 新規セッションで開始、または既存セッションへ追加指示
- **信頼できる完了判定** — `turn/end` が `completed` / `max-tokens` のときだけ成功
- **永続化** — SQLite にタスク・セッション・カーソル付きイベントを保存
- **冪等性** — 同じ `client_request_id` の再送で二重実行しない
- **キャンセル** — 待機中は即時、実行中は DSH ランタイムを停止し、セッションは次回再開
- **provider ルーティング** — 既定は `commandcode`。タスク単位で `provider` / `model` を上書き可能（`opencode-go` など）。旧モデル名は設定可能なエイリアスで正規化され、既定ルートの切り替えは設定変更だけで済みます
- **プロジェクト単位の作業** — ワークスペース直下の相対 `cwd` を指定してリポジトリ内で実行できます。`..`・絶対パス・ジャンクション経由の脱出は拒否されます
- **セッション再利用** — 同じワークスペースと `cwd` のタスクは直近のブリッジセッションを再利用し、同じ DSH 会話・プロンプトキャッシュを継続します
- **多層防御** — ループバック bind、Bearer スコープ、ワークスペース allowlist、`realpath` 正規化、秘密情報の伏せ字、DSH 承認の自動拒否（バイパスしない）
- **実行時依存ゼロ** — Node.js の型ストリッピングと `node:sqlite`。ビルド不要

## 必要環境

| | |
| --- | --- |
| OS | Windows 10 / 11 |
| Node.js | **24 以上**（ネイティブの型ストリッピングと `node:sqlite` を使用） |
| DSH | `dsh` が解決でき、`sdk` プロファイルが動くこと |
| 認証情報 | DSH の資格情報ストア（`%USERPROFILE%\.dsh\.credentials.yaml`）に provider のキーがあること |
| ネットワーク | Tailscale（Serve で HTTPS 公開。**Funnel は使わない**） |

既定の `commandcode` ルートだけを初回に `sdk` プロファイルへ導入します（OpenCode Go を使う場合のみ追加）。

```powershell
dsh plugin --profile sdk add "@mars-sea/dsh-commandcode-provider@0.21.5"  # commandcode（既定）
# 任意: dsh plugin --profile sdk add "@sagmans/dsh-provider-extra@0.8.1"  # opencode-go
dsh --profile sdk --dump-config   # llm-commandcode / dsh-provider-extra が見えること
```

> `llm-pi-ai` の設定だけではルートが登録されません。プラグインが無いと
> `no adapter registered for provider "..."` になります。

## クイックスタート

```powershell
git clone https://github.com/tonbiattack/dsh-agent-bridge.git
cd dsh-agent-bridge
npm install

Copy-Item config.example.json config.json
# workspaces[].path を実在するディレクトリへ変更する

npm run token                     # トークンを表示（秘密にする）
$env:DSH_BRIDGE_TOKEN = "<表示されたトークン>"

npm run doctor                    # 設定・ワークスペース・DSH 起動・ルートを確認
npm start                         # http://127.0.0.1:8787
```

動作確認:

```powershell
curl.exe http://127.0.0.1:8787/healthz
curl.exe -H "Authorization: Bearer $env:DSH_BRIDGE_TOKEN" `
  http://127.0.0.1:8787/v1/capabilities
```

`config.json` は git 管理外です。トークンは `tokenEnv` で環境変数から渡してください。

## 使い方

### Muse（または任意の HTTP クライアント）から

| 手順 | リクエスト |
| --- | --- |
| 1. 確認 | `GET /v1/workspaces` |
| 2. 開始 | `POST /v1/tasks` |
| 3. 待つ | `GET /v1/tasks/{id}`（または `/events`） |
| 4. 継続 | `POST /v1/sessions/{id}/tasks` |
| 5. 中止 | `POST /v1/tasks/{id}/cancel` |

```bash
curl -s https://<host>.<tailnet>.ts.net:8443/v1/tasks \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "workspace_id": "demo",
    "cwd": "dsh-agent-bridge",
    "prompt": "このリポジトリの未対応 TODO を要約して",
    "client_request_id": "muse-20261207-001"
  }'
```

```json
{
  "task_id": "task_...",
  "session_id": "session-...",
  "status": "queued",
  "replayed": false
}
```

`202 Accepted`。`status` が終端になるまでポーリングします。

```json
{
  "status": "succeeded",
  "finish_reason": "completed",
  "result_summary": "残っている TODO は 3 件です: ...",
  "error": null
}
```

同じセッションへ追加指示（同時に 1 タスクまで。実行中なら `409 session_busy`）:

```bash
curl -s https://<host>.<tailnet>.ts.net:8443/v1/sessions/$SESSION_ID/tasks \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt": "次に 1 件目のテストを追加して"}'
```

タスク単位のモデル上書き:

```json
{
  "workspace_id": "demo",
  "prompt": "パーサーをリファクタリングして",
  "provider": "commandcode",
  "model": "stealth/glyph-cluster:free"
}
```

省略時は `adapter.provider` / `adapter.model` が使われます。`cwd` は任意で、ワークスペース直下の相対ディレクトリのみ指定できます。同じワークスペースと `cwd` のタスクは直近のブリッジセッションを再利用して再開するため、プロジェクトごとに会話が分かれます。同じ `client_request_id` で再送するときは `provider` / `model` / `cwd` も同じ値にしてください（違う値は `409 idempotency_conflict`）。

### タスクの状態

```text
queued ──▶ running ──▶ succeeded
   │           ├─────▶ failed
   │           ├─────▶ cancelled      （実行中に中止）
   │           └─────▶ interrupted    （ブリッジ再起動）
   └──────────────▶ cancelled         （待機中に中止）
```

`waiting_for_input` は予約済みです。v0.1 では DSH の承認要求を拒否するため発生しません。

## API

| メソッド | パス | スコープ | 説明 |
| --- | --- | --- | --- |
| `GET` | `/healthz` | — | 死活確認（公開） |
| `GET` | `/v1/capabilities` | read | 機能・制限・セキュリティモデル |
| `GET` | `/v1/workspaces` | read | 許可ワークスペース |
| `GET` | `/v1/sessions?workspace_id=` | read | セッション一覧 |
| `POST` | `/v1/tasks` | execute | 新規セッション + タスク |
| `POST` | `/v1/sessions/{id}/tasks` | execute | 追加指示 |
| `GET` | `/v1/tasks/{id}` | read | 状態・結果・エラー |
| `GET` | `/v1/tasks/{id}/events?after=&limit=` | read | カーソル付きイベント |
| `POST` | `/v1/tasks/{id}/cancel` | cancel | 中止要求 |

エラーは 1 つの封筒に統一:

```json
{ "error": { "code": "session_busy", "message": "...", "retryable": true, "details": {} } }
```

主なコード: `unauthorized` / `forbidden` / `workspace_denied` / `not_found` /
`session_busy` / `idempotency_conflict` / `queue_full` / `rate_limited` /
`turn_timeout` / `dsh_exited`。

契約の全体: [`openapi/openapi.yaml`](openapi/openapi.yaml)。

## 設定

[`config.example.json`](config.example.json) を参照。

| キー | 説明 |
| --- | --- |
| `server.host` / `server.port` | 待受（既定 `127.0.0.1:8787`） |
| `server.maxBodyBytes` | リクエスト上限（既定 256 KiB） |
| `auth.tokens[]` | `tokenEnv` / `tokenSha256` / `token` のいずれか + `scopes` |
| `auth.requestsPerMinute` | トークンごとのレート制限 |
| `workspaces[]` | `id` / `path` / `allowed`。`id` が API の値 |
| `adapter.kind` | `real`（DSH SDK）または `mock`（テスト用） |
| `adapter.provider` / `model` | 既定の DSH ルート（`commandcode` / `deepseek/deepseek-v4.1-flash`） |
| `adapter.routes` | provider ごとの `defaultModel` と `aliases`（短いモデル名の正規化） |
| `adapter.dsh.command` | `dsh` が解決できない場合の上書き |
| `adapter.dsh.patch` | DSH プロファイルへ当てる追加パッチ |
| `limits.*` | 同時実行数・キュー長・プロンプト長・イベント保持数 |
| `store.path` | SQLite ファイル（既定 `./data/bridge.sqlite`） |

## セキュリティ

このブリッジは、外部サービスに「自分の PC で作業を実行させる」権限を与えます。
それ相応に扱ってください。

- ループバックに bind し、公開は **Tailscale Serve 経由のみ**（`Funnel` は off）。
- 高エントロピーの Bearer トークン。`read` / `execute` / `cancel` を分離できる。
- ワークスペースは allowlist のみ。パスは `realpath` で正規化し、ジャンクション／シンボリックリンク経由の脱出を防ぐ。
- DSH のサンドボックスと承認ポリシーは**バイパスしません**。承認要求は自動で拒否し、承認を成功に変換しません。
- Bearer トークンや API キー様の文字列は、ログと API 応答から伏せます。
- ブリッジ再起動時に実行中だったタスクは `interrupted` になり、**自動再送しません**。

### tailnet へ公開する

```powershell
# 既存の :443 プロキシを壊さないよう専用ポートを使う
tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status
tailscale funnel status     # off であること
```

これで `https://<ホスト名>.<tailnet>.ts.net:8443` から到達できます。
アクセス範囲は tailnet の ACL で制限してください。

## 開発

```powershell
npm run check      # tsc --noEmit + モックアダプタの単体・API テスト
npm run test:real  # 実 DSH の E2E（DSH_BRIDGE_REAL_E2E=1）
```

```powershell
$env:DSH_BRIDGE_REAL_E2E = "1"
$env:DSH_BRIDGE_REAL_PROVIDER = "commandcode"
$env:DSH_BRIDGE_REAL_MODEL = "deepseek/deepseek-v4.1-flash"
npm run test:real
```

E2E は `initialize → prompt → turn/end` を検証し、完了したターンを確認します。
プラグインや資格情報が無い場合は**失敗として返る**こと（成功扱いにしないこと）を確認してください。

プロジェクト構成:

```text
src/
  adapters/       モック + DSH SDK（stdio JSON-RPC）アダプタ
  app.ts          HTTP ルーティング
  task-manager.ts キュー・状態遷移・復旧
  store.ts        SQLite 永続化
  config.ts       設定の読み込みと検証
openapi/          OpenAPI 3.1 契約
docs/             SPEC / RESEARCH / OPERATIONS / DECISIONS
test/             node:test の単体・API・実 E2E
```

## 既知の制限

- 実行中のターンは DSH SDK プロセスの終了で止めます（SDK にターン単位のキャンセルが無いため）。セッションは次の指示で再開します。
- セッション再利用はブリッジが作ったセッションが対象です。既存の DSH セッションは発見・再開しない（`session_discovery` は false）ため、その会話履歴とプロバイダ側キャッシュは引き継げません。プロジェクト最初のタスクは新規セッションになります。2 件目以降でキャッシュが効いているかは provider の使用量表示（Command Code の cached prompt tokens など）で確認できます。
- 承認が必要な操作は実行できません（承認は自動拒否）。
- ブリッジ再起動時に実行中だったタスクは `interrupted` になり、自動再試行はしません。
- トークンストリーミングはしません。イベント API をポーリングしてください。
- マルチユーザー・課金リレー・MCP・複数 PC は対象外です（[`docs/DECISIONS.md`](docs/DECISIONS.md) 参照）。

## ドキュメント

| ドキュメント | 内容 |
| --- | --- |
| [`docs/SPEC.md`](docs/SPEC.md) | プロダクトと API の要件 |
| [`docs/RESEARCH.md`](docs/RESEARCH.md) | DSH SDK プロトコルの根拠とルートの注意 |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | 自動起動・バックアップ・復旧・削除 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | 設計判断とトレードオフ |
| [`openapi/openapi.yaml`](openapi/openapi.yaml) | API 契約 |

## コントリビュート

1. 変更内容を Issue で説明する
2. ブランチを作り、変更を焦点を絞る
3. `npm run check` を実行する（アダプタを触ったら `npm run test:real` も）
4. プルリクエストを開く

Issue やログに、トークン・ワークスペースの中身・個人パスを含めないでください。

## ライセンス

[MIT](LICENSE) © 2026 tonbiattack

---

<div align="center">

クラウドが計画し、PC が実行する。そんなホームラボのために。

</div>
