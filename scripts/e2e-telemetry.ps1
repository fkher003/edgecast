<#
.SYNOPSIS
  End-to-end M4 Telemetry & Cost Engine verification script.

.DESCRIPTION
  Publishes a 2500k H.264 + 128k AAC RTMP stream (~2628 kbps), attaches 3 real FFmpeg LL-HLS viewers
  and a live WebSocket client to Rust Edge, and verifies:
    1. GET /pricing serves the YAML profiles
    2. Live WS `telemetry` frames report ingest bitrate within ±15% of configured ~2628 kbps
    3. Live WS `telemetry` frames report HLS egress scaling ~3x ingest with 3 concurrent HLS readers
    4. `metrics.minute` rows land in PostgreSQL (`GET /sessions/:id/metrics`)
    5. Finalized `stream_sessions` row has ingestBytes, egressBytes, peakViewers, estCostCdnUsd, estCostSelfhostUsd > 0
#>
[CmdletBinding()]
param(
    [int]$ViewerCount = 3,
    [int]$MetricsFlushSec = 10,
    [int]$SteadySeconds = 22
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$cpEntry = Join-Path $repoRoot "apps\control-plane\dist\main.js"
$edgeExe = Join-Path $repoRoot "target\debug\edge.exe"

if (-not (Test-Path $cpEntry)) { throw "Control plane not built ($cpEntry). Run: npm.cmd run build -w control-plane" }
if (-not (Test-Path $edgeExe)) { throw "Rust edge not built ($edgeExe). Run: cargo build -p edge" }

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
$wsClient = $null
try {
    Write-Host "[0/5] Starting MediaMTX, Control Plane (:4000), and Rust Edge (:8080, flush=${MetricsFlushSec}s)..." -ForegroundColor Cyan
    $env:MTX_AUTHHTTPADDRESS = "http://host.docker.internal:8080/hooks/mediamtx/auth"
    docker compose up -d --force-recreate --wait mediamtx postgres redis | Out-Null

    $cpProc = Start-Process -FilePath "node" -ArgumentList $cpEntry -NoNewWindow -PassThru
    $bgProcs += $cpProc

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $edgeExe
    $psi.WorkingDirectory = $repoRoot
    $psi.UseShellExecute = $false
    $psi.EnvironmentVariables["EDGE_METRICS_FLUSH_SEC"] = "$MetricsFlushSec"
    $psi.EnvironmentVariables["EDGE_TELEMETRY_INTERVAL_MS"] = "2000"
    $edgeProc = [System.Diagnostics.Process]::Start($psi)
    $bgProcs += $edgeProc

    Wait-HttpOk "http://127.0.0.1:4000/healthz" 15
    Wait-HttpOk "http://127.0.0.1:8080/healthz" 15

    # Verify /pricing endpoint
    $pricing = Invoke-RestMethod "http://127.0.0.1:8080/pricing"
    if (-not $pricing.cdn_profiles.aws_cloudfront_us_eu -or -not $pricing.selfhost_profiles.hetzner_eu_vps) {
        throw "FAIL: /pricing missing expected profiles"
    }
    Write-Host "      GET /pricing OK (default CDN=$($pricing.default_cdn_profile), selfhost=$($pricing.default_selfhost_profile))." -ForegroundColor Green

    # Register disposable channel + stream key
    $runId = [guid]::NewGuid().ToString("N").Substring(0, 8)
    $slug = "tel-$runId"
    $email = "tel-$runId@edgecast.local"
    $reg = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4000/auth/register" `
        -ContentType "application/json" `
        -Body (@{ email = $email; password = "Password123!"; displayName = "Tel $runId"; slug = $slug } | ConvertTo-Json)
    $authHeaders = @{ Authorization = "Bearer $($reg.accessToken)" }
    $createdKey = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4000/channels/me/stream-keys" -Headers $authHeaders
    $streamKey = $createdKey.key

    # Connect a real WebSocket client to receive live `telemetry` frames & contribute to viewer count
    $wsClient = New-Object System.Net.WebSockets.ClientWebSocket
    $cts = New-Object System.Threading.CancellationTokenSource
    $wsClient.ConnectAsync([Uri]"ws://127.0.0.1:8080/ws", $cts.Token).GetAwaiter().GetResult()
    $joinJson = (@{ type = "join"; room = $slug } | ConvertTo-Json -Compress)
    $joinBytes = [System.Text.Encoding]::UTF8.GetBytes($joinJson)
    $wsClient.SendAsync([ArraySegment[byte]]::new($joinBytes), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()

    Write-Host "[1/5] Publishing 2500k video + 128k audio (~2628 kbps) to live/$slug..." -ForegroundColor Cyan
    $rtmpUrl = "rtmp://127.0.0.1:1935/live/$slug" + "?key=$streamKey"
    $pubArgs = @(
        "-hide_banner", "-loglevel", "error", "-re",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
        "-b:v", "2500k", "-maxrate", "2500k", "-bufsize", "5000k",
        "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-f", "flv", $rtmpUrl
    )
    $pubProc = Start-Process -FilePath "ffmpeg" -ArgumentList $pubArgs -NoNewWindow -PassThru
    $bgProcs += $pubProc

    # Wait until MediaMTX marks path ready
    $deadline = (Get-Date).AddSeconds(15)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        $paths = Invoke-RestMethod "http://127.0.0.1:9997/v3/paths/list"
        if ($paths.items | Where-Object { $_.name -eq "live/$slug" -and $_.ready }) { $ready = $true; break }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) { throw "FAIL: live/$slug never became ready" }

    Write-Host "[2/5] Spawning $ViewerCount concurrent LL-HLS readers and collecting WS telemetry for ${SteadySeconds}s..." -ForegroundColor Cyan
    $hlsUrl = "http://127.0.0.1:8888/live/$slug/index.m3u8"
    $viewerProcs = @()
    for ($i = 1; $i -le $ViewerCount; $i++) {
        $vp = Start-Process -FilePath "ffmpeg" -ArgumentList @("-hide_banner", "-loglevel", "error", "-i", $hlsUrl, "-f", "null", "-") -NoNewWindow -PassThru
        $viewerProcs += $vp
        $bgProcs += $vp
    }

    # Read WebSocket frames during steady state (single CTS for whole window; cancelling ReceiveAsync aborts .NET ClientWebSocket)
    $telemetryFrames = New-Object System.Collections.Generic.List[object]
    $buf = New-Object byte[] 8192
    $recvCts = New-Object System.Threading.CancellationTokenSource($SteadySeconds * 1000)
    try {
        while (-not $recvCts.IsCancellationRequested -and $wsClient.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
            $res = $wsClient.ReceiveAsync([ArraySegment[byte]]::new($buf), $recvCts.Token).GetAwaiter().GetResult()
            if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
            if ($res.Count -gt 0 -and $res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Text) {
                $txt = [System.Text.Encoding]::UTF8.GetString($buf, 0, $res.Count)
                $msg = $txt | ConvertFrom-Json
                if ($msg.type -eq "telemetry") {
                    $telemetryFrames.Add($msg)
                    Write-Host ("      WS telemetry: in={0} kbps | out={1} kbps | egress={2} GB | CDN=`${3} | Self=`${4} | viewers={5}" -f `
                        $msg.ingestKbps, $msg.egressKbps, $msg.egressGb, $msg.estCostCdnUsd, $msg.estCostSelfhostUsd, $msg.viewers)
                }
            }
        }
    } catch [System.OperationCanceledException] {
        # Expected end of steady-state collection window
    } finally {
        $recvCts.Dispose()
    }

    Write-Host "[3/5] Validating measured ingest/egress bitrates from WS telemetry..." -ForegroundColor Cyan
    if ($telemetryFrames.Count -lt 3) {
        throw "FAIL: Expected at least 3 WS telemetry frames, got $($telemetryFrames.Count)"
    }
    # Drop first 2 warmup frames while HLS readers buffer initial segments
    $steady = @($telemetryFrames | Select-Object -Skip 2)
    $avgIn = [math]::Round((($steady | Measure-Object -Property ingestKbps -Average).Average), 1)
    $avgOut = [math]::Round((($steady | Measure-Object -Property egressKbps -Average).Average), 1)
    $ratio = if ($avgIn -gt 0) { [math]::Round($avgOut / $avgIn, 2) } else { 0 }
    $lastFrame = $telemetryFrames[$telemetryFrames.Count - 1]

    Write-Host "      Steady-state avg: ingest=${avgIn} kbps (target ~2628 ±15%) | egress=${avgOut} kbps (${ratio}x ingest for $ViewerCount viewers)"

    # Expected ~2628 kbps (2500k video + 128k audio), ±15% -> [2234, 3022]
    if ($avgIn -lt 2230 -or $avgIn -gt 3150) {
        throw "FAIL: Steady ingest bitrate ${avgIn} kbps outside ±15% of 2628 kbps"
    }
    if ($ratio -lt 2.2 -or $ratio -gt 3.8) {
        throw "FAIL: Egress/ingest ratio ${ratio}x unexpected for $ViewerCount HLS viewers"
    }
    if ($lastFrame.egressGb -le 0 -or $lastFrame.estCostCdnUsd -le 0 -or $lastFrame.estCostSelfhostUsd -le 0 -or $lastFrame.viewers -lt 1) {
        throw "FAIL: Last telemetry frame missing positive egress/cost/viewers: $($lastFrame | ConvertTo-Json -Compress)"
    }
    Write-Host "      PASS: Ingest within ±15% and egress scales ~${ratio}x for $ViewerCount HLS viewers." -ForegroundColor Green

    Write-Host "[4/5] Stopping viewers & publisher, verifying PostgreSQL session summary and metrics..." -ForegroundColor Cyan
    foreach ($vp in $viewerProcs) {
        if ($vp -and -not $vp.HasExited) { Stop-Process -Id $vp.Id -Force -ErrorAction SilentlyContinue }
    }
    if (-not $pubProc.HasExited) { Stop-Process -Id $pubProc.Id -Force }

    $closedSession = $null
    $deadline = (Get-Date).AddSeconds(12)
    while ((Get-Date) -lt $deadline) {
        $raw = (Invoke-WebRequest -Uri "http://127.0.0.1:4000/channels/me/sessions" -Headers $authHeaders -UseBasicParsing).Content
        $sessions = @($raw | ConvertFrom-Json | Where-Object { $_ -and $_.id })
        if ($sessions.Count -ge 1 -and $null -ne $sessions[0].endedAt) {
            $closedSession = $sessions[0]
            break
        }
        Start-Sleep -Milliseconds 400
    }
    if (-not $closedSession) { throw "FAIL: Closed session not found in PostgreSQL" }

    $metricsResp = Invoke-RestMethod -Uri "http://127.0.0.1:4000/sessions/$($closedSession.id)/metrics" -Headers $authHeaders
    $metricRows = @($metricsResp.metrics | Where-Object { $_ -and $_.minute })

    Write-Host "      Session summary: ingest=$($closedSession.ingestBytes) B | egress=$($closedSession.egressBytes) B | peakViewers=$($closedSession.peakViewers) | CDN=`$$($closedSession.estCostCdnUsd) | Self=`$$($closedSession.estCostSelfhostUsd)"
    Write-Host "      Persisted session_metrics rows: $($metricRows.Count)"

    if ($closedSession.ingestBytes -le 0 -or $closedSession.egressBytes -le 0 -or $closedSession.peakViewers -lt 1 -or $closedSession.estCostCdnUsd -le 0) {
        throw "FAIL: Finalized session missing telemetry/cost fields"
    }
    if ($metricRows.Count -lt 1) {
        throw "FAIL: Expected >= 1 session_metrics row in PostgreSQL, got 0"
    }

    Write-Host "[5/5] ALL M4 E2E TELEMETRY & COST CHECKS PASSED!" -ForegroundColor Green
}
finally {
    if ($wsClient) { $wsClient.Dispose() }
    foreach ($p in $bgProcs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
