<#
.SYNOPSIS
  Runs Playwright E2E tests against the full EdgeCast stack (Compose postgres/redis/mediamtx/stream-sim
  + Control Plane :4000 + Rust Edge :8080 + Next.js web :3000).
#>
[CmdletBinding()]
param(
    [string]$ScreenshotDir = ""
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$cpEntry = Join-Path $repoRoot "apps\control-plane\dist\main.js"
$edgeExe = Join-Path $repoRoot "target\debug\edge.exe"

if (-not (Test-Path $cpEntry)) { throw "Control plane not built. Run: npm.cmd run build -w control-plane" }
if (-not (Test-Path $edgeExe)) { throw "Rust edge not built. Run: cargo build -p edge" }

function Wait-Http([string]$Url, [int]$TimeoutSec = 25) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 400) { return }
        } catch {}
        Start-Sleep -Milliseconds 300
    }
    throw "Timed out waiting for $Url"
}

$bgProcs = @()
try {
    Write-Host "[1/4] Ensuring Compose infra + demo seed..." -ForegroundColor Cyan
    $env:MTX_AUTHHTTPADDRESS = "http://host.docker.internal:8080/hooks/mediamtx/auth"
    docker compose up -d --force-recreate --wait postgres redis mediamtx | Out-Null
    $env:DATABASE_URL = "postgresql://edgecast:edgecast@127.0.0.1:5432/edgecast?schema=public"
    npm.cmd run seed -w control-plane | Out-Null

    Write-Host "[2/4] Starting Control Plane (:4000), Rust Edge (:8080), Next.js (:3000), and stream-sim..." -ForegroundColor Cyan
    $bgProcs += Start-Process -FilePath "node" -ArgumentList $cpEntry -NoNewWindow -PassThru
    $bgProcs += Start-Process -FilePath $edgeExe -WorkingDirectory $repoRoot -NoNewWindow -PassThru
    $bgProcs += Start-Process -FilePath "npm.cmd" -ArgumentList @("run", "start", "-w", "web") -WorkingDirectory $repoRoot -NoNewWindow -PassThru

    Wait-Http "http://127.0.0.1:4000/healthz" 20
    Wait-Http "http://127.0.0.1:8080/healthz" 20
    Wait-Http "http://127.0.0.1:3000" 25

    # Start Compose stream-sim profile AFTER Edge is listening so the RTMP auth hook accepts it
    docker compose --profile simulate up -d stream-sim | Out-Null

    # Wait until live/demo is ready in MediaMTX
    $deadline = (Get-Date).AddSeconds(20)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        $paths = Invoke-RestMethod "http://127.0.0.1:9997/v3/paths/list"
        if ($paths.items | Where-Object { $_.name -eq "live/demo" -and $_.ready }) { $ready = $true; break }
        Start-Sleep -Milliseconds 400
    }
    if (-not $ready) { throw "stream-sim did not become ready on MediaMTX" }
    Write-Host "      Full stack is LIVE (live/demo ready)." -ForegroundColor Green

    Write-Host "[3/4] Running Playwright E2E tests..." -ForegroundColor Cyan
    if ($ScreenshotDir) {
        New-Item -ItemType Directory -Force -Path $ScreenshotDir | Out-Null
        $env:E2E_SCREENSHOT_DIR = $ScreenshotDir
    }
    npm.cmd run test:e2e -w web
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "[4/4] PLAYWRIGHT E2E PASSED!" -ForegroundColor Green
}
finally {
    $ErrorActionPreference = "Continue"
    docker compose --profile simulate rm -sf stream-sim 2>&1 | Out-Null
    foreach ($p in $bgProcs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
    # Ensure child `next start` node process spawned by npm.cmd is stopped cleanly
    Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue |
        ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
}
