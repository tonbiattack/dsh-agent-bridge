# DSH SDK 実態調査（Issue #1）

調査日: 2026-12-07 / 対象: この PC にインストール済みの DeepSeek Harness

## 結論

- DSH には **公式の SDK（stdio JSON-RPC）** がある。`dsh sdk`（プロファイル `sdk`）で起動でき、
  HTTP サーバではなく **標準入出力上の JSON-RPC 2.0** で会話する。非公式 API の逆解析は不要。
- ブリッジは SDK を子プロセスとして起動し、`initialize` → `session/prompt`
  → `session.event`（`turn/end` まで）→ `shutdown` の順で使う。
- **キャンセル API はプロトコルに存在しない。** 実行中のターンを止めるには SDK プロセスを終了する。
  セッションは永続化されているため、次の指示で `session/resume` して継続できる。
- **完了判定は `turn/end` のみ**を信頼する。無出力や一定時間の沈黙では完了にしない。
- この PC ではモデル実行が **アカウント残高不足（402 ACCOUNT_QUOTA）** で失敗することを実測した。
  ブリッジはこれを `failed` タスクとして正しく返す（成功扱いにしない）。

## 検証環境

| 項目 | 値 |
| --- | --- |
| OS | Windows |
| Node.js | v26.13.1 |
| DSH | 0.2.2-rc.5 |
| DSH パッケージ | `C:\Users\teni2\AppData\Local\nvm\v26.13.1\node_modules\@deepseek-ai\dsh` |
| プロファイル | `sdk`（`dsh-base` + SDK サーバ） |
| 保存先 | `%USERPROFILE%\.dsh`（`sessions/<encoded-cwd>/session-<uuid>/session.v4.jsonl.zstd`） |

起動コマンド:

```powershell
dsh sdk
# 実体: node <dsh>/lib/bin.js --profile sdk
```

`dsh sdk --help` の説明は "Serve DeepSeek Harness SDK clients over stdio JSON-RPC."。

## プロトコル（実測で確認）

改行区切りの JSON-RPC 2.0。stdout はプロトコル専用、診断ログは stderr。

### クライアント → サーバ

| メソッド | 用途 |
| --- | --- |
| `initialize` | `cwd` / `provider` / `model` / `approvalRequests` / `capabilities` を渡して起動 |
| `session/prompt` | セッションにプロンプトを追加（`{sessionId, contentBlocks}`、戻り値は `{messageId}`） |
| `session/query` | スラッシュコマンド実行（通常プロンプトは `session/prompt`） |
| `session/resume` | 永続化済みセッションを復元 |
| `session/wait` | ルートと配下エージェントが idle になるまで待つ |
| `session/working-directory/get` / `set` | 作業ディレクトリの取得・変更 |
| `shutdown` | ランタイム終了 |

### サーバ → クライアント（通知）

| 通知 | 意味 |
| --- | --- |
| `session.event` | 永続イベント。`turn/start`、`assistant/message`、`turn/end` など |
| `session.status` | `idle` / `running` |
| `session.query.completed` | **コマンド実行時のみ**。通常プロンプトでは来ない |
| `subagent.started` / `subagent.finished` | サブエージェントの開始・終了 |
| `approval/request` | 承認要求（`approvalRequests: true` のとき） |
| `user-question/ask` | ユーザーへの質問（`capabilities.userQuestions: true` のとき） |

### 完了とエラー

`turn/end` の `reason.kind` で判定する。

| kind | ブリッジでの扱い |
| --- | --- |
| `completed` | 成功 |
| `max-tokens` | 成功（`finish_reason: max-tokens`） |
| `error` / `blocked` | 失敗（`reason.error.code` をそのまま使用） |
| `aborted` | キャンセル（プロセス終了時） |

## 実測結果

1. `initialize` → `{"serverInfo":{"name":"deepseek-harness-sdk-runtime","version":"0.0.1"}}`
2. `session/prompt` は即座に `{messageId}` を返す（**これは受理であって完了ではない**）。
3. イベント順序の例: `turn/start` → `step/start` → `system/message` → `user/message`
   → `assistant/attempt` → `step/end` → `turn/end`。
4. アシスタント本文は `session.event.event.data.message.content` の text ブロック。
5. `provider: deepseek-official` / `model: deepseek-flash`:
   `MISSING_CREDENTIAL`（`DEEPSEEK_API_KEY` 未設定）。
6. `provider: deepseek-account`:
   `ACCOUNT_QUOTA` / HTTP 402 "Insufficient Balance"。認証は通るが残高不足。
7. `shutdown` → プロセスは exit code 0 で終了。

> 認証情報は SDK プロファイルでは GUI の資格情報ストアを既定で使わない。
> `DEEPSEEK_API_KEY` を環境変数で渡すか、プロファイルの `credentials` 行を有効化する
> （`dsh --profile sdk --patch <file>`）。ブリッジは `adapter.dsh.patch` で対応可能。

## 設計への影響

| 制約 | 対応 |
| --- | --- |
| プロンプト単位のキャンセルが無い | 実行中タスクは SDK プロセスを終了し、`cancelled` として記録。次回は `session/resume` |
| 1 セッション = 1 エージェント | アクティブタスクはセッションごとに 1 本（`session_busy`） |
| 複数セッションを 1 プロセスで共有すると巻き添え停止 | **タスクごとに 1 プロセス**（またはセッションリース単位）で分離 |
| 承認 UI が無い | `approval/request` は自動で `rejected`。必要なら `waiting_for_input` として扱う将来拡張 |
| 完了イベントが非同期 | `turn/end` を待ち、タイムアウト時はプロセス終了＋`turn_timeout` |

## 代替案の検討

- **公式 HTTP API**: 無い。SDK は stdio のみ。
- **PC からの outbound polling**: DSH が直接到達可能なため不要。将来 DSH 側から
  ブリッジへ接続できない構成（NAT 越え等）では、ブリッジがジョブをポーリングする方式に
  差し替えられるようアダプタ境界を分離してある。
- **MCP**: ツール呼び出しは REST と同等の権限・冪等性が必要。MVP では採用せず Issue #7 で判断。

## モデルルートの注意（2026-12-07 追記）

`dsh --profile sdk` の既定構成には `deepseek-official` / `deepseek-account` しか
ルートが無く、`llm-pi-ai` の `providers` に `logfare` 等を足しても
`no adapter registered for provider "logfare"` になる。OpenCode Go / Command Code は
プロファイルへ provider プラグインを入れる必要がある:

```powershell
dsh plugin --profile sdk add "@sagmans/dsh-provider-extra@0.8.1"
dsh plugin --profile sdk add "@mars-sea/dsh-commandcode-provider@0.18.0"
```

導入後は `dsh --profile sdk --dump-config` に `dsh-provider-extra` と
`llm-commandcode` が現れ、`opencode-go` / `commandcode` ルートが使える。
実測（2026-12-07）: `opencode-go/deepseek-v4.1-flash` と
`commandcode/stealth/glyph-cluster:free` の両方で `turn/end` completed を確認。
API キーは `~/.dsh/.credentials.yaml` の資格情報ストアから読まれる
（環境変数 `OPENCODE_API_KEY` / `COMMANDCODE_API_KEY` でも可）。

## 再現手順

```powershell
node <dsh>/lib/bin.js --profile sdk
# 1 行目に initialize を送る（1 行 1 JSON）
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"cwd":"C:/apps/dsh-agent-bridge","provider":"deepseek-account","model":"deepseek-flash","approvalRequests":true}}
# 続けて session/prompt
{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"session-<uuid>","contentBlocks":[{"type":"text","text":"hi"}]}}
# session.event を読み、turn/end の reason を確認する
```

実装は `src/adapters/dsh-sdk.ts`、自動検証は `test/real-e2e.test.ts` を参照。
