<#
.SYNOPSIS
  End-to-end M2 verification script: MediaMTX (HTTP auth hook) <-> Rust Edge <-> Redis <-> NestJS Control Plane <-> PostgreSQL.

.DESCRIPTION
  Starts compiled `control-plane` (port 4000) and `edge` (port 8080) on the host, recreates MediaMTX with
  `authMethod: http`, and verifies all 5 ingest/lifecycle/revocation cases + auth hook latency:
    1. Invalid stream key -> FFmpeg rejected
    2. Valid stream key with wrong slug -> FFmpeg rejected
    3. Valid stream key + matching slug -> FFmpeg publishes, `stream_sessions` row created (`endedAt = null`)
    4. Stop FFmpeg -> `stream_sessions.endedAt` populated via Redis Streams
    5. Rotate key while live -> active FFmpeg publisher kicked in < 3 seconds
    6. Quick auth hook latency probe (200 Redis-cached requests -> p50 / p99 ms)
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$cpEntry = Join-Path $repoRoot "apps\control-plane\dist\main.js"
$edgeExe = Join-Path $repoRoot "target\debug\edge.exe"

if (-not (Test-Path $cpEntry)) { throw "Control plane not built ($cpEntry). Run: npm.cmd run build -w control-plane" }
if (-not (Test-Path $edgeExe)) { throw "Rust edge not built ($edgeExe). Run: cargo build -p edge" }

function Start-FfmpegPublish([string]$Slug, [string]$Key) {
    $url = "rtmp://127.0.0.1:1935/live/$Slug" + "?key=$Key"
    $args = @(
        "-hide_banner", "-loglevel", "error", "-re",
        "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
        "-b:v", "800k", "-g", "15", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k",
        "-f", "flv", $url
    )
    $proc = Start-Process -FilePath "ffmpeg" -ArgumentList $args -NoNewWindow -PassThru
    $null = $proc.Handle # ensures ExitCode is populated on Windows PowerShell 5.1
    return $proc
}

function Wait-HttpOk([string]$Url, [int]$TimeoutSec = 15) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-RestMethod -Uri $Url -TimeoutSec 2
            if ($r.status -eq "ok") { return }
        } catch {}
        Start-Sleep -Milliseconds 250
    }
    throw "Timed out waiting for $Url"
}

$bgProcs = @()
try {
    Write-Host "[0/6] Ensuring MediaMTX is up with HTTP auth hook, starting Control Plane & Rust Edge..." -ForegroundColor Cyan
    $env:MTX_AUTHHTTPADDRESS = "http://host.docker.internal:8080/hooks/mediamtx/auth"
    docker compose up -d --force-recreate --wait mediamtx | Out-Null

    $cpProc = Start-Process -FilePath "node" -ArgumentList $cpEntry -NoNewWindow -PassThru
    $bgProcs += $cpProc
    $edgeProc = Start-Process -FilePath $edgeExe -NoNewWindow -PassThru
    $bgProcs += $edgeProc

    Wait-HttpOk "http://127.0.0.1:4000/healthz" 15
    Wait-HttpOk "http://127.0.0.1:8080/healthz" 15
    Write-Host "      Control Plane (:4000) and Rust Edge (:8080) are healthy." -ForegroundColor Green

    # Register a fresh disposable user + channel + stream key for this run
    $runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
    $slug = "e2e-$runId"
    $email = "e2e-$runId@edgecast.local"
    $reg = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4000/auth/register" `
        -ContentType "application/json" `
        -Body (@{ email = $email; password = "Password123!"; displayName = "E2E $runId"; slug = $slug } | ConvertTo-Json)
    $jwt = $reg.accessToken
    $authHeaders = @{ Authorization = "Bearer $jwt" }

    $createdKey = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4000/channels/me/stream-keys" -Headers $authHeaders
    $streamKey = $createdKey.key
    Write-Host "      Created disposable channel live/$slug with fresh stream key."

    # 1. Invalid key -> rejected
    Write-Host "[1/6] Testing invalid stream key (must be rejected)..." -ForegroundColor Cyan
    $pBadKey = Start-FfmpegPublish -Slug $slug -Key "live_invalid_key_00000"
    $exited = $pBadKey.WaitForExit(8000)
    if (-not $exited -or $pBadKey.ExitCode -eq 0) {
        if (-not $exited) { Stop-Process -Id $pBadKey.Id -Force }
        throw "FAIL: FFmpeg with invalid key was NOT rejected!"
    }
    Write-Host "      PASS: invalid key rejected (ffmpeg exit code $($pBadKey.ExitCode))." -ForegroundColor Green

    # 2. Valid key with wrong slug -> rejected
    Write-Host "[2/6] Testing valid key on wrong channel slug (must be rejected)..." -ForegroundColor Cyan
    $pBadSlug = Start-FfmpegPublish -Slug "wrong-slug-99" -Key $streamKey
    $exited = $pBadSlug.WaitForExit(8000)
    if (-not $exited -or $pBadSlug.ExitCode -eq 0) {
        if (-not $exited) { Stop-Process -Id $pBadSlug.Id -Force }
        throw "FAIL: FFmpeg with wrong slug was NOT rejected!"
    }
    Write-Host "      PASS: slug mismatch rejected (ffmpeg exit code $($pBadSlug.ExitCode))." -ForegroundColor Green

    # 3. Valid key + matching slug -> accepted + session.started persisted
    Write-Host "[3/6] Testing valid publish + session.started persistence via Redis Streams..." -ForegroundColor Cyan
    $pGood = Start-FfmpegPublish -Slug $slug -Key $streamKey
    $bgProcs += $pGood

    $sessionStarted = $null
    $deadline = (Get-Date).AddSeconds(12)
    while ((Get-Date) -lt $deadline) {
        if ($pGood.HasExited) { throw "FAIL: valid FFmpeg exited early with code $($pGood.ExitCode)" }
        $raw = (Invoke-WebRequest -Uri "http://127.0.0.1:4000/channels/me/sessions" -Headers $authHeaders -UseBasicParsing).Content
        $sessions = @($raw | ConvertFrom-Json | Where-Object { $_ -and $_.id })
        if ($sessions.Count -ge 1) {
            $sessionStarted = $sessions[0]
            break
        }
        Start-Sleep -Milliseconds 400
    }
    if (-not $sessionStarted -or $null -ne $sessionStarted.endedAt) {
        throw "FAIL: Expected open stream_sessions row, got: $($sessionStarted | ConvertTo-Json -Compress)"
    }
    Write-Host "      PASS: stream live & session created (id=$($sessionStarted.id), sourceId=$($sessionStarted.mediamtxSourceId))." -ForegroundColor Green

    # 4. Stop FFmpeg -> session.ended populated
    Write-Host "[4/6] Stopping FFmpeg and verifying session.ended is persisted..." -ForegroundColor Cyan
    Stop-Process -Id $pGood.Id -Force
    $sessionEnded = $null
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) {
        $raw = (Invoke-WebRequest -Uri "http://127.0.0.1:4000/channels/me/sessions" -Headers $authHeaders -UseBasicParsing).Content
        $sessions = @($raw | ConvertFrom-Json | Where-Object { $_ -and $_.id })
        if ($sessions.Count -ge 1 -and $null -ne $sessions[0].endedAt) {
            $sessionEnded = $sessions[0]
            break
        }
        Start-Sleep -Milliseconds 400
    }
    if (-not $sessionEnded) { throw "FAIL: session.ended was not persisted within 10s" }
    Write-Host "      PASS: session closed (endedAt=$($sessionEnded.endedAt), ingestBytes=$($sessionEnded.ingestBytes))." -ForegroundColor Green

    # 5. Rotate key while live -> publisher kicked in < 3s
    Write-Host "[5/6] Starting live stream, then rotating stream key (must kick FFmpeg in < 3s)..." -ForegroundColor Cyan
    $pLive = Start-FfmpegPublish -Slug $slug -Key $streamKey
    $bgProcs += $pLive

    # Wait for path to be ready in MediaMTX
    $ready = $false
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) {
        if ($pLive.HasExited) { throw "FAIL: live publisher exited before rotate" }
        $paths = Invoke-RestMethod "http://127.0.0.1:9997/v3/paths/list"
        $found = $paths.items | Where-Object { $_.name -eq "live/$slug" -and $_.ready }
        if ($found) { $ready = $true; break }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) { throw "FAIL: stream never became ready before rotate" }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $null = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4000/channels/me/stream-keys/rotate" -Headers $authHeaders
    $kickedInTime = $pLive.WaitForExit(3000)
    $sw.Stop()
    if (-not $kickedInTime) {
        Stop-Process -Id $pLive.Id -Force
        throw "FAIL: Active publisher was NOT kicked within 3s after rotate!"
    }
    Write-Host "      PASS: Active FFmpeg publisher kicked in $($sw.ElapsedMilliseconds) ms (< 3000 ms)." -ForegroundColor Green

    # 6. Quick auth hook latency probe (Redis cache hit)
    Write-Host "[6/6] Measuring Rust auth hook latency (200 sequential Redis-hit requests)..." -ForegroundColor Cyan
    $demoBody = '{"action":"publish","path":"live/demo","query":"key=live_devkey_change_me","ip":"127.0.0.1","protocol":"rtmp"}'
    $samples = New-Object System.Collections.Generic.List[double]
    # Warmup
    for ($i = 0; $i -lt 10; $i++) {
        $null = Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:8080/hooks/mediamtx/auth" -ContentType "application/json" -Body $demoBody -UseBasicParsing
    }
    for ($i = 0; $i -lt 200; $i++) {
        $t = [System.Diagnostics.Stopwatch]::StartNew()
        $r = Invoke-WebRequest -Method Post -Uri "http://127.0.0.1:8080/hooks/mediamtx/auth" -ContentType "application/json" -Body $demoBody -UseBasicParsing
        $t.Stop()
        if ($r.StatusCode -ne 200) { throw "Unexpected hook status $($r.StatusCode)" }
        $samples.Add($t.Elapsed.TotalMilliseconds)
    }
    $sorted = $samples | Sort-Object
    $p50 = [math]::Round($sorted[99], 2)
    $p95 = [math]::Round($sorted[189], 2)
    $p99 = [math]::Round($sorted[197], 2)
    Write-Host "      PASS: Auth hook Redis-hit latency -> p50=${p50} ms | p95=${p95} ms | p99=${p99} ms" -ForegroundColor Green

    Write-Host "`nALL M2 E2E INGEST CHECKS PASSED!" -ForegroundColor Green
}
finally {
    foreach ($p in $bgProcs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
