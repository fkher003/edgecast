<#
.SYNOPSIS
  M0 Telemetry Spike: Verify MediaMTX v3 Control API & Prometheus counters for RTMP ingest and LL-HLS egress.
  Answers: Which counter accurately reflects real HLS viewer egress (paths[].bytesSent vs hlsmuxers[].bytesSent)?

.DESCRIPTION
  Requires `docker compose up -d --wait` (mediamtx healthy) and host `ffmpeg`/`ffprobe`.
  Phase 1 (0 viewers, 15s):  publishes 2500k video + 128k audio via RTMP, verifies ffprobe on LL-HLS, measures counters.
  Phase 2 (2 HLS viewers, 20s): spawns 2 ffmpeg HLS readers, measures delta bytesSent across paths, hlsmuxers, metrics.
#>
[CmdletBinding()]
param(
    [string]$Slug = "demo",
    [string]$Key = "live_devkey_change_me",
    [string]$Bitrate = "2500k",
    [int]$Phase1Seconds = 12,
    [int]$Phase2Seconds = 20,
    [int]$ViewerCount = 2
)

$ErrorActionPreference = "Stop"

$apiBase = "http://127.0.0.1:9997"
$metricsUrl = "http://127.0.0.1:9998/metrics"
$hlsUrl = "http://127.0.0.1:8888/live/$Slug/index.m3u8"
$rtmpUrl = "rtmp://127.0.0.1:1935/live/$Slug" + "?key=$Key"
$pathName = "live/$Slug"

function Get-Snapshot {
    $paths = Invoke-RestMethod -Uri "$apiBase/v3/paths/list" -TimeoutSec 5
    $hlsMuxers = $null
    $hlsEndpoint = "/v3/hlsmuxers/list"
    try {
        $hlsMuxers = Invoke-RestMethod -Uri "$apiBase/v3/hlsmuxers/list" -TimeoutSec 5
    } catch {
        try {
            $hlsEndpoint = "/v3/hls/muxers/list"
            $hlsMuxers = Invoke-RestMethod -Uri "$apiBase/v3/hls/muxers/list" -TimeoutSec 5
        } catch {
            $hlsEndpoint = "unavailable"
        }
    }
    $rtmpConns = $null
    try {
        $rtmpConns = Invoke-RestMethod -Uri "$apiBase/v3/rtmpconns/list" -TimeoutSec 5
    } catch {
        try {
            $rtmpConns = Invoke-RestMethod -Uri "$apiBase/v3/rtmp/conns/list" -TimeoutSec 5
        } catch {}
    }

    $promRaw = (Invoke-WebRequest -Uri $metricsUrl -UseBasicParsing -TimeoutSec 5).Content
    $promLines = $promRaw -split "`n" | Where-Object { $_ -match 'bytes_received|bytes_sent' -and $_ -notmatch '^#' }

    $p = $paths.items | Where-Object { $_.name -eq $pathName } | Select-Object -First 1
    $m = if ($hlsMuxers -and $hlsMuxers.items) { $hlsMuxers.items | Where-Object { $_.path -eq $pathName } | Select-Object -First 1 } else { $null }
    $r = if ($rtmpConns -and $rtmpConns.items) { $rtmpConns.items | Where-Object { $_.path -eq $pathName } | Select-Object -First 1 } else { $null }

    return [PSCustomObject]@{
        ts                = (Get-Date).ToString("o")
        hlsEndpoint       = $hlsEndpoint
        pathReady         = if ($p) { $p.ready } else { $false }
        pathTracks        = if ($p) { $p.tracks } else { @() }
        pathReadersCount  = if ($p -and $p.readers) { $p.readers.Count } else { 0 }
        pathReaders       = if ($p -and $p.readers) { $p.readers } else { @() }
        pathBytesReceived = if ($p) { [int64]$p.bytesReceived } else { 0 }
        pathBytesSent     = if ($p) { [int64]$p.bytesSent } else { 0 }
        hlsBytesSent      = if ($m) { [int64]$m.bytesSent } else { -1 }
        rtmpBytesReceived = if ($r) { [int64]$r.bytesReceived } else { -1 }
        promLines         = @($promLines)
        rawPath           = $p
        rawHlsMuxer       = $m
    }
}

$procs = @()
try {
    Write-Host "[1/5] Starting synthetic RTMP publisher ($Bitrate video + 128k audio -> $pathName)..." -ForegroundColor Cyan
    $pubArgs = @(
        "-hide_banner", "-loglevel", "error", "-re",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
        "-b:v", $Bitrate, "-maxrate", $Bitrate, "-bufsize", "5000k",
        "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-f", "flv", $rtmpUrl
    )
    $pubProc = Start-Process -FilePath "ffmpeg" -ArgumentList $pubArgs -NoNewWindow -PassThru
    $procs += $pubProc

    # Wait until MediaMTX reports path ready
    $deadline = (Get-Date).AddSeconds(20)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        if ($pubProc.HasExited) { throw "Publisher ffmpeg exited early with code $($pubProc.ExitCode)" }
        $snap = Get-Snapshot
        if ($snap.pathReady) { $ready = $true; break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw "Timed out waiting for path $pathName to become ready" }
    Write-Host "      Path $pathName is ready. Tracks: $($snap.pathTracks -join ', ')" -ForegroundColor Green

    Write-Host "[2/5] Phase 1: 0 viewers for ${Phase1Seconds}s..." -ForegroundColor Cyan
    $s0 = Get-Snapshot
    Start-Sleep -Seconds $Phase1Seconds
    $s1 = Get-Snapshot

    $p1InKbps = [math]::Round((($s1.pathBytesReceived - $s0.pathBytesReceived) * 8) / ($Phase1Seconds * 1000), 1)
    $p1PathOutKbps = [math]::Round((($s1.pathBytesSent - $s0.pathBytesSent) * 8) / ($Phase1Seconds * 1000), 1)
    $p1HlsOutKbps = if ($s1.hlsBytesSent -ge 0 -and $s0.hlsBytesSent -ge 0) {
        [math]::Round((($s1.hlsBytesSent - $s0.hlsBytesSent) * 8) / ($Phase1Seconds * 1000), 1)
    } else { -1 }

    Write-Host "      Phase 1 (0 viewers): path.in=${p1InKbps} kbps | path.out=${p1PathOutKbps} kbps | hlsmuxer.out=${p1HlsOutKbps} kbps (hlsEndpoint=$($s1.hlsEndpoint))"

    Write-Host "[3/5] Running ffprobe on LL-HLS ($hlsUrl)..." -ForegroundColor Cyan
    $probeJson = & ffprobe -v error -print_format json -show_streams $hlsUrl 2>&1
    if ($LASTEXITCODE -ne 0) { throw "ffprobe failed: $probeJson" }
    $probe = $probeJson | ConvertFrom-Json
    $codecs = ($probe.streams | ForEach-Object { "$($_.codec_type):$($_.codec_name)" }) -join ", "
    Write-Host "      ffprobe OK -> $codecs" -ForegroundColor Green

    Write-Host "[4/5] Phase 2: Spawning $ViewerCount concurrent HLS viewers for ${Phase2Seconds}s..." -ForegroundColor Cyan
    for ($i = 1; $i -le $ViewerCount; $i++) {
        $vArgs = @("-hide_banner", "-loglevel", "error", "-i", $hlsUrl, "-f", "null", "-")
        $procs += Start-Process -FilePath "ffmpeg" -ArgumentList $vArgs -NoNewWindow -PassThru
    }
    # Give viewers 4s to pull initial playlist/segments and reach steady state
    Start-Sleep -Seconds 4
    $s2 = Get-Snapshot
    Start-Sleep -Seconds $Phase2Seconds
    $s3 = Get-Snapshot

    $p2InKbps = [math]::Round((($s3.pathBytesReceived - $s2.pathBytesReceived) * 8) / ($Phase2Seconds * 1000), 1)
    $p2PathOutKbps = [math]::Round((($s3.pathBytesSent - $s2.pathBytesSent) * 8) / ($Phase2Seconds * 1000), 1)
    $p2HlsOutKbps = if ($s3.hlsBytesSent -ge 0 -and $s2.hlsBytesSent -ge 0) {
        [math]::Round((($s3.hlsBytesSent - $s2.hlsBytesSent) * 8) / ($Phase2Seconds * 1000), 1)
    } else { -1 }

    Write-Host "[5/5] Summary:" -ForegroundColor Cyan
    Write-Host "      Phase 2 ($ViewerCount viewers):"
    Write-Host "        path.bytesReceived   delta -> $p2InKbps kbps  (raw $($s3.pathBytesReceived - $s2.pathBytesReceived) B)"
    Write-Host "        path.bytesSent       delta -> $p2PathOutKbps kbps  (raw $($s3.pathBytesSent - $s2.pathBytesSent) B)"
    Write-Host "        hlsmuxer.bytesSent   delta -> $p2HlsOutKbps kbps  (raw $($s3.hlsBytesSent - $s2.hlsBytesSent) B)"
    Write-Host "        path.readers count         -> $($s3.pathReadersCount) ($(($s3.pathReaders | ForEach-Object { $_.type }) -join ', '))"
    Write-Host "      Prometheus byte metrics sample:"
    $s3.promLines | ForEach-Object { Write-Host "        $_" }

    $outDir = Join-Path $PSScriptRoot "out"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $report = [PSCustomObject]@{
        testedAt         = (Get-Date).ToString("o")
        configuredBitrate = "$Bitrate video + 128k audio"
        viewerCount      = $ViewerCount
        ffprobeCodecs    = $codecs
        hlsEndpoint      = $s3.hlsEndpoint
        phase1_0viewers  = [PSCustomObject]@{ seconds = $Phase1Seconds; pathInKbps = $p1InKbps; pathOutKbps = $p1PathOutKbps; hlsOutKbps = $p1HlsOutKbps }
        phase2_Nviewers  = [PSCustomObject]@{ seconds = $Phase2Seconds; pathInKbps = $p2InKbps; pathOutKbps = $p2PathOutKbps; hlsOutKbps = $p2HlsOutKbps; readersCount = $s3.pathReadersCount }
        promLines        = $s3.promLines
        samplePathJson   = $s3.rawPath
        sampleHlsJson    = $s3.rawHlsMuxer
    }
    $reportPath = Join-Path $outDir "results.json"
    $report | ConvertTo-Json -Depth 8 | Set-Content -Path $reportPath -Encoding UTF8
    Write-Host "`nSaved full spike report to $reportPath" -ForegroundColor Green
}
finally {
    foreach ($p in $procs) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
