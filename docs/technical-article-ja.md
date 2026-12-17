# 外部AIからローカルのDSHに作業を依頼する：RESTとSDKをつなぐブリッジの設計

## はじめに

外部のAIに相談した内容を、手元のPCで動くDeepSeek Harness（DSH）の作業につなぎたいことがあります。作業を依頼して終わりではなく、進捗を確認し、同じセッションに追加指示できると便利です。

そこで、HTTPリクエストを受け取り、ローカルのDSH SDKに指示を渡す [DSH Agent Bridge](https://github.com/tonbiattack/dsh-agent-bridge) を作りました。この記事では、非同期処理の完了判定、再送時の重複防止、実行権限の境界を中心に説明します。

参照する実装はコミット [`55253b090ebe992c6b28ffeb662ff238ea32eba8`](https://github.com/tonbiattack/dsh-agent-bridge/tree/55253b090ebe992c6b28ffeb662ff238ea32eba8) です。DSH SDKの検証記録はDSH 0.2.2-rc.5でのもので、後のバージョンで同じ挙動を保証するものではありません。

## 構成と技術選定

BridgeはNode.js 24以降とTypeScriptで実装しています。Node.jsの型ストリッピングでTypeScriptを直接実行し、タスクの保存には `node:sqlite`、テストには `node:test` を使います。実行時依存を増やさずに配布したいという判断は、[設計記録](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/docs/DECISIONS.md) に残しています。

外部クライアントに見せるREST APIと、DSHのstdio JSON-RPCは別のインターフェースです。Bridge自身はモデルAPIを呼ばず、DSHのプロファイルに登録されたプロバイダーを使います。

```mermaid
flowchart LR
  Client[外部クライアント] -->|HTTPS・Bearer| Serve[Tailscale Serve]
  Serve -->|loopback HTTP| API[Bridge REST API]
  API --> Manager[TaskManager]
  Manager --> DB[(SQLite)]
  Manager --> Adapter[DSH SDK adapter]
  Adapter -->|stdio JSON-RPC| DSH[DSH SDKプロセス]
  DSH --> Workspace[許可された作業ディレクトリ]
```

図は推奨構成です。TailscaleのACLやBridgeのトークン設定は別途必要です。ワークスペースを開始ディレクトリとして制限しても、DSHが使えるツールの権限まで自動的に限定されるわけではありません。

## 受理と完了を分ける

クライアントは `POST /v1/tasks` でタスクを作り、返されたIDを使って状態を問い合わせます。受付時のHTTP 202は、作業が成功したという意味ではありません。

DSH SDKの `session/prompt` も、応答を返した時点ではプロンプトを受け付けた段階です。Bridgeのアダプターは、その後の `session.event` を読み、対象セッションの `turn/end` を待ちます。無出力の時間を完了の根拠にはしません。

```typescript
// 説明用に条件を抜粋
const reason = await turnEnded
const kind = reason.kind ?? 'unknown'
if (kind === 'completed' || kind === 'max-tokens') {
  return { finishReason: kind }
}
```

実際の処理は [`src/adapters/dsh-sdk.ts`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/adapters/dsh-sdk.ts#L113-L147) と [終了理由の判定](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/adapters/dsh-sdk.ts#L189-L213) にあります。Bridgeは `completed` と `max-tokens` を成功状態にしますが、後者では回答が途中で切れている可能性があります。利用側は `status` だけでなく `finish_reason` と結果を確認する必要があります。タイムアウトや終了イベント前のプロセス終了は失敗として扱います。

## 再送と同時実行を区別する

通信が途切れたとき、クライアントには「依頼が届かなかった」のか「届いたが応答を受け取れなかった」のか分かりません。同じ依頼をそのまま送り直すと、ファイル変更などの副作用が二重に走るおそれがあります。

Bridgeは任意の `client_request_id` と、ワークスペース、プロンプト、プロバイダー、モデルなどから作った指紋を保存します。同じID・同じ指紋なら既存タスクを返し、同じIDで内容が違えば `409 idempotency_conflict` を返します。IDを指定しない依頼の重複排除は行いません。

```typescript
// src/store.ts の重複判定を抜粋
if (input.clientRequestId !== null) {
  const existing = this.findTaskByClientRequestId(input.clientRequestId)
  if (existing !== null) {
    return existing.requestFingerprint === input.requestFingerprint
      ? { outcome: 'replayed', task: existing }
      : { outcome: 'conflict', task: existing }
  }
}
```

[`TaskStore.createTask`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/store.ts#L175-L233) はSQLiteの `BEGIN IMMEDIATE` 内で重複とセッションの稼働状態を確認し、タスクと最初のイベントを記録します。同じセッションへの追加指示は、実行待ちを含むアクティブなタスクがあると `session_busy` になります。別セッションの並列数は設定で制限します。

これは万能な一度だけの実行保証ではありません。キーを変えた再送や、実行中にプロセスが落ちた後の外部副作用は別途判断が必要です。

## キャンセルと再起動時の状態

当時のSDK検証ではターン単位のキャンセル手段を確認できなかったため、BridgeはアクティブなタスクごとにSDKプロセスを起動します。待機中ならタスクを `cancelled` にし、実行中は `cancel_requested` を記録してプロセスを終了します。セッションが保存されていれば、後の依頼で `session/resume` を試みます。

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  running --> succeeded
  running --> failed
  running --> cancel_requested
  cancel_requested --> cancelled
  running --> interrupted: Bridge再起動時
  cancel_requested --> interrupted: Bridge再起動時
```

Bridge再起動時は、実行途中だったタスクを `interrupted` にし、結果不明の処理を自動再送しません。一方、待機中のタスクはキューから再開します。実装は [`TaskManager.recover`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/task-manager.ts#L73-L78) と [`interruptActiveTasks`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/store.ts) を参照してください。プロセス終了は、それまでに行ったファイル変更などを取り消す操作ではありません。

## 実行境界と情報の取り扱い

このAPIの `execute` 権限は、単に文字列を保存する権限ではありません。外部からの指示をローカルのDSHに渡すため、DSHのツールやOSユーザーに与えられた権限の範囲で作業が行われます。

Bridgeは次の層を組み合わせています。

- 待ち受けは既定でloopbackとし、推奨構成ではTailscale ServeとtailnetのACLを使う。`devNoAuth` はローカル開発用で、外部連携時には使わない
- Bearerトークンに `read`・`execute`・`cancel` のスコープを割り当てる
- APIに任意のローカルパスを渡さず、設定済みのワークスペースIDを指定する
- SDKからの承認要求は自動拒否し、承認を迂回しない
- ワークスペースの実パスを設定読み込み時に解決し、診断やイベントの一部には秘密情報らしい文字列のマスクを試みる

ただし、実パスの解決や開始ディレクトリの指定は、ファイルシステム全体を隔離するサンドボックスではありません。また、参照実装の最終 `result_summary` は長さを制限して保存・返却しますが、そこに秘密情報の除去は適用していません。マスク処理も完全ではなく、実装内には値を含む一致部分に文字列を付け加えるパターンがあります。プロンプト、出力、SQLite、ログを含めて機密情報を扱わない前提で運用し、公開前に修正・検証する必要があります。[認証処理](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/auth.ts) と [マスク処理](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/src/util.ts#L26-L35) も確認してください。

## テストと未検証の範囲

[`test/api.test.ts`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/test/api.test.ts) はモックアダプターを使い、認証、スコープ、重複送信、セッションの排他、キャンセル、失敗、イベント取得などを検査します。[`test/store.test.ts`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/test/store.test.ts) は再起動時の状態やイベントの順序を扱います。

実際のDSHを使う [`test/real-e2e.test.ts`](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/test/real-e2e.test.ts) は明示的に有効化した場合のみ実行され、モデルの利用枠を消費します。SDKの初期化から応答までのテストであり、HTTPから外部AIまでの経路全体を検証するものではありません。[当時の調査記録](https://github.com/tonbiattack/dsh-agent-bridge/blob/55253b090ebe992c6b28ffeb662ff238ea32eba8/docs/RESEARCH.md) には、認証や残高不足の失敗と、別ルートでの `completed` の確認が記載されています。今回の記事作成時には実DSHによる再検証や性能測定を行っていません。

MVPの関連実装は [PR #8](https://github.com/tonbiattack/dsh-agent-bridge/pull/8)、タスクごとのモデル指定は [PR #9](https://github.com/tonbiattack/dsh-agent-bridge/pull/9) にあります。MCPやプッシュ通知を採らず、RESTで状態を問い合わせる判断は設計記録に残しています。

## おわりに

外部からAIに作業を依頼するときは、HTTPの受理と実行結果を分け、再送と中断の扱いを決めておく必要があります。DSH Agent Bridgeでは、終了イベント、冪等キー、永続化された状態を使って、その境界を明示しました。

一方で、ワークスペースIDや部分的なマスクだけで実行権限や機密情報が完全に守られるわけではありません。接続先の権限、保存するデータ、公開範囲を確認してから使う必要があります。
