<#
.SYNOPSIS
  Push a synthetic live stream (test pattern + 440 Hz tone) to MediaMTX over RTMP using host FFmpeg.
  Lets you test the whole pipeline end-to-end without OBS.

.EXAMPLE
  ./scripts/simulate-stream.ps1                                   # live/demo, 2500k, until Ctrl+C
  ./scripts/simulate-stream.ps1 -Slug demo -Key live_xxx -Duration 60
  ./scripts/simulate-stream.ps1 -Bitrate 6000k -Size 1920x1080 -Fps 60
#>
[CmdletBinding()]
param(
    [string]$Slug = "demo",
    [string]$Key = "live_devkey_change_me",
    [string]$Server = "rtmp://localhost:1935/live",
    [string]$Bitrate = "2500k",
    [string]$Size = "1280x720",
    [int]$Fps = 30,
    [int]$Duration = 0   # seconds; 0 = run until Ctrl+C
)

$ErrorActionPreference = "Stop"
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    throw "ffmpeg not found on PATH. Install it (winget install Gyan.FFmpeg) or use: docker compose --profile simulate up -d stream-sim"
}

# Bitrate like "2500k" -> numeric kbps for bufsize (2x bitrate)
$kbps = [int]($Bitrate.TrimEnd('k', 'K'))
$gop = $Fps  # 1 keyframe per second -> aligns with 1s LL-HLS segments
$url = "$Server/$Slug" + "?key=$Key"

$ffArgs = @(
    "-hide_banner", "-loglevel", "warning", "-stats",
    "-re",
    "-f", "lavfi", "-i", "testsrc2=size=$($Size):rate=$Fps",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"
)
if ($Duration -gt 0) { $ffArgs += @("-t", "$Duration") }
$ffArgs += @(
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
    "-b:v", $Bitrate, "-maxrate", $Bitrate, "-bufsize", "$($kbps * 2)k",
    "-g", "$gop", "-keyint_min", "$gop", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
    "-f", "flv", $url
)

Write-Host "Publishing $Size@$Fps $Bitrate -> $Server/$Slug (key hidden)" -ForegroundColor Cyan
Write-Host "Playback: http://localhost:8888/live/$Slug/index.m3u8" -ForegroundColor Cyan
& ffmpeg @ffArgs
exit $LASTEXITCODE
