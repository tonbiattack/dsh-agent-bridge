# 運用手順（Windows 常駐）

## 配置

```
C:\apps\dsh-agent-bridge\
  config.json          # config.example.json から作成。Git 管理外
  data\bridge.sqlite   # タスク・セッション・イベント
```

`config.json`、`data/`、`.env` は `.gitignore` 済み。

## 起動

```powershell
cd C:\apps\dsh-agent-bridge
$env:DSH_BRIDGE_TOKEN = "<token>"
$env:DEEPSEEK_API_KEY = "<key>"   # DSH の資格情報ストアを使う場合は不要
npm start
```

`npm start` は `node src/index.ts serve --config config.json`。ビルド不要（Node の型ストリッピング）。

## ログオン時の自動起動（タスクスケジューラ）

`scripts/start-bridge.ps1` が起動役を兼ねる。すでに `/healthz` が応答する場合は
二重起動せず終了し、そうでなければ `node src/index.ts serve` を起動してプロセスに
張り付く。プロセスが異常終了するとスクリプトも非ゼロで終わるため、タスクスケジューラの
「失敗時に再起動」が効く。ログは `data\bridge.out.log` / `data\bridge.err.log` に
書き出し、起動時に直前のログを `.1` へ退避する。

現在のユーザーでログオン時に起動し、失敗時は 1 分間隔で再試行する登録例:

```powershell
$repo = "C:\apps\dsh-agent-bridge"
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f (Join-Path $repo "scripts\start-bridge.ps1")) `
  -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName "DshAgentBridge" -Action $action `
  -Trigger $trigger -Settings $settings -Principal $principal `
  -Description "DSH Agent Bridge (Muse tailnet connector)" -Force

Start-ScheduledTask -TaskName "DshAgentBridge"   # 手動で今すぐ起動
Get-ScheduledTaskInfo -TaskName "DshAgentBridge" # LastTaskResult / 実行状態の確認
```

資格情報は DSH の資格情報ストア（`dsh` にサインイン済みならその保存内容）を使うため、
通常は環境変数の登録は不要。`DSH_BRIDGE_TOKEN` をトークン解決に使う構成にした場合だけ、
**ユーザー環境変数**として設定してからログオンする（タスクはログオン時の環境を引き継ぐ）。

ウィンドウを出したくない場合は、タスクスケジューラの「ユーザーがログオンしているかどうかに
かかわらず実行する」を選ぶ（パスワード保存が必要）。もしくは NSSM / WinSW でサービス化する。

### 停止

```powershell
Stop-ScheduledTask -TaskName "DshAgentBridge"
# または実行中プロセスを確認して停止
Get-Process node | Where-Object { $_.Path -like "*node*" } | Select-Object Id, Path
```

SIGINT/SIGTERM（Windows では Ctrl+C / プロセス終了）で、実行中タスクを中断し
DB を閉じてから終了する。`shutdownGraceMs` を超える場合は強制終了。

## 状態確認

```powershell
curl.exe http://127.0.0.1:8787/healthz
npm run doctor
```

`doctor` は設定・ワークスペース実パス・キューの件数・DSH への `initialize` を確認する。
失敗時は終了コード 1。

## 障害時の挙動

| 状況 | ブリッジの挙動 |
| --- | --- |
| DSH が起動しない / コマンドが見つからない | タスクは `failed`（`dsh_not_found` / `dsh_exited`）。ブリッジ自体は稼働継続 |
| モデルの資格情報が無い | `failed`（`MISSING_CREDENTIAL`、`retryable: true`） |
| 残高不足 | `failed`（`ACCOUNT_QUOTA`）。再試行しても成功しない |
| ターンが `turnTimeoutMs` を超える | SDK プロセスを終了し `failed`（`turn_timeout`） |
| ブリッジ再起動 | 実行中だったタスクは `interrupted`。**自動再送しない**。待機中は再開 |
| DSH がターン途中で落ちる | `failed`（`dsh_exited`）。セッションは次回 `session/resume` |

`interrupted` は「結果不明」を意味する。外部 AI は `GET /v1/tasks/{id}` と
イベントで状況を確認し、必要なら**新しい `client_request_id`** で再指示する。

## バックアップ

```powershell
# ブリッジを止めてから
Copy-Item data\bridge.sqlite "backup\bridge-$(Get-Date -Format yyyyMMdd-HHmm).sqlite"
```

WAL モードのため、稼働中にコピーする場合は SQLite の `VACUUM INTO` を使う:

```powershell
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('data/bridge.sqlite');db.exec(\"VACUUM INTO 'backup/bridge.sqlite'\");db.close()"
```

## 更新

```powershell
git pull --ff-only
npm install
npm run check
# ブリッジを再起動
```

スキーマは起動時に `user_version` を見て初期化する。既存 DB がある場合はそのまま使う。

## アンインストール / データ削除

1. タスク（またはサービス）を停止・削除
2. `C:\apps\dsh-agent-bridge` を削除
3. ユーザー環境変数 `DSH_BRIDGE_TOKEN` / `DEEPSEEK_API_KEY` を削除（他用途で使っていなければ）
4. `data/bridge.sqlite` を削除（会話のプロンプト・結果が含まれる）
5. Tailscale Serve の設定を削除: `tailscale serve reset`

## ログ

標準出力へ JSON Lines で出る。タスクスケジューラから起動する場合、
`Start-Transcript` か `Start-Process -RedirectStandardOutput` でファイルへ落とす:

```powershell
Start-Process node -ArgumentList "src\index.ts serve --config config.json" `
  -WorkingDirectory "C:\apps\dsh-agent-bridge" `
  -RedirectStandardOutput "logs\bridge.out.log" `
  -RedirectStandardError "logs\bridge.err.log" -WindowStyle Hidden
```

`logging.level` は `debug` / `info` / `warn` / `error`。
Bearer トークンや API キー様の文字列はログ・API 応答で伏せるが、
プロンプト本文と結果はタスク DB に残るため、バックアップの扱いに注意する。
