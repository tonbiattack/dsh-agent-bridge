<#
.SYNOPSIS
  Starts DSH Agent Bridge for the signed-in user.

.DESCRIPTION
  Used by the "DshAgentBridge" scheduled task. The script stays attached to the
  bridge process, so Task Scheduler can restart it when the process exits with
  a non-zero code. If a healthy bridge already listens on the configured port,
  the script exits with 0 and does not start a second instance.
#>
[CmdletBinding()]
param(
  [string]$ConfigPath = 'config.json',
  [int]$HealthPort = 8787
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot

function Test-BridgeHealth {
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$HealthPort/healthz" -TimeoutSec 3 -UseBasicParsing
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (Test-BridgeHealth) {
  Write-Output 'bridge is already healthy; nothing to start'
  exit 0
}

$node = $null
foreach ($candidate in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    'C:\nvm4w\nodejs\node.exe'
  )) {
  if (Test-Path -LiteralPath $candidate) { $node = $candidate; break }
}
if (-not $node) {
  $node = (Get-Command node -ErrorAction Stop).Source
}

$dataDir = Join-Path $repo 'data'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$log = Join-Path $dataDir 'bridge.out.log'
$errLog = Join-Path $dataDir 'bridge.err.log'
foreach ($file in @($log, $errLog)) {
  if (Test-Path -LiteralPath $file) {
    Copy-Item -LiteralPath $file -Destination "$file.1" -Force
  }
}

$process = Start-Process -FilePath $node `
  -ArgumentList @('src/index.ts', 'serve', '--config', $ConfigPath) `
  -WorkingDirectory $repo `
  -RedirectStandardOutput $log `
  -RedirectStandardError $errLog `
  -WindowStyle Hidden `
  -PassThru

$process.WaitForExit()
exit $process.ExitCode
