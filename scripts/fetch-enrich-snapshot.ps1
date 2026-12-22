# Fetch the live collector snapshot and write an enrichment report.
#
# Most useful Phase A extras: ranked holdings, growth vs last publish,
# uptime SLA, and player-pin stubs at holding centroids.
#
# Manual:  .\scripts\fetch-enrich-snapshot.ps1
# Optional: .\scripts\fetch-enrich-snapshot.ps1 -CollectorUrl http://127.0.0.1:4100
param(
  [string]$CollectorUrl = $(if ($env:COLLECTOR_URL) { $env:COLLECTOR_URL } else { "http://127.0.0.1:4100" }),
  [string]$Out = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not $Out) {
  $Out = Join-Path $RepoRoot "logs\enrichment.json"
}

$SnapshotUrl = ($CollectorUrl.TrimEnd("/") + "/api/snapshot")
$Tmp = Join-Path $env:TEMP "kottai-enrich-snapshot.json"
$Baseline = Join-Path $RepoRoot "apps\web\public\data\snapshot.json"
$NodeScript = Join-Path $RepoRoot "scripts\enrich-snapshot.mjs"

Write-Host "Fetching $SnapshotUrl ..."
try {
  Invoke-WebRequest -Uri $SnapshotUrl -OutFile $Tmp -UseBasicParsing -TimeoutSec 60
} catch {
  Write-Error "Collector unreachable at $SnapshotUrl. Is docker compose up? $_"
  exit 1
}

$nodeArgs = @(
  $NodeScript,
  $Tmp,
  "--baseline", $Baseline,
  "-o", $Out
)
node @nodeArgs
exit $LASTEXITCODE
