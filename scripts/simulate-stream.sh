#!/usr/bin/env sh
# Push a synthetic live stream to MediaMTX over RTMP (Linux/macOS/WSL/CI counterpart of simulate-stream.ps1).
# Usage: SLUG=demo KEY=live_xxx BITRATE=2500k DURATION=60 ./scripts/simulate-stream.sh
set -eu

SLUG="${SLUG:-demo}"
KEY="${KEY:-live_devkey_change_me}"
SERVER="${SERVER:-rtmp://localhost:1935/live}"
BITRATE="${BITRATE:-2500k}"
SIZE="${SIZE:-1280x720}"
FPS="${FPS:-30}"
DURATION="${DURATION:-0}"

KBPS="${BITRATE%k}"
DUR_ARGS=""
[ "$DURATION" -gt 0 ] && DUR_ARGS="-t $DURATION"

echo "Publishing ${SIZE}@${FPS} ${BITRATE} -> ${SERVER}/${SLUG} (key hidden)"
echo "Playback: http://localhost:8888/live/${SLUG}/index.m3u8"

# shellcheck disable=SC2086
exec ffmpeg -hide_banner -loglevel warning -stats -re \
  -f lavfi -i "testsrc2=size=${SIZE}:rate=${FPS}" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  $DUR_ARGS \
  -c:v libx264 -preset veryfast -tune zerolatency \
  -b:v "$BITRATE" -maxrate "$BITRATE" -bufsize "$((KBPS * 2))k" \
  -g "$FPS" -keyint_min "$FPS" -sc_threshold 0 -pix_fmt yuv420p \
  -c:a aac -b:a 128k -ar 48000 \
  -f flv "${SERVER}/${SLUG}?key=${KEY}"
