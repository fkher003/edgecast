'use client';

import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Radio, Volume2, VolumeX, Clock } from 'lucide-react';
import { hlsPlaylistUrl } from '@/lib/config';

interface HlsPlayerProps {
  slug: string;
  liveFromWs: boolean;
}

export function HlsPlayer({ slug, liveFromWs }: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [streamReady, setStreamReady] = useState(false);
  const [muted, setMuted] = useState(true);
  const [latencySec, setLatencySec] = useState<number | null>(null);
  const [statusLabel, setStatusLabel] = useState<'connecting' | 'live' | 'offline'>('connecting');

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const playlistUrl = hlsPlaylistUrl(slug);
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let latencyTimer: ReturnType<typeof setInterval> | null = null;
    let destroyed = false;

    const attach = () => {
      if (destroyed || !videoRef.current) return;
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      if (Hls.isSupported()) {
        const hls = new Hls({
          lowLatencyMode: true,
          liveSyncDurationCount: 2,
          liveMaxLatencyDurationCount: 5,
          maxLiveSyncPlaybackRate: 1.5,
          backBufferLength: 10,
          enableWorker: true,
        });
        hlsRef.current = hls;

        hls.loadSource(playlistUrl);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setStreamReady(true);
          setStatusLabel('live');
          video.muted = true;
          setMuted(true);
          void video.play().catch(() => {
            // Browser autoplay policy fallback — user can click play
          });
        });

        hls.on(Hls.Events.FRAG_LOADED, () => {
          setStreamReady(true);
          setStatusLabel('live');
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
            return;
          }
          // Network error (e.g., 404 while offline) -> show offline and retry periodically
          setStreamReady(false);
          setStatusLabel('offline');
          setLatencySec(null);
          hls.destroy();
          hlsRef.current = null;
          if (!destroyed) {
            retryTimer = setTimeout(attach, 2500);
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari native HLS fallback
        video.src = playlistUrl;
        video.onloadedmetadata = () => {
          setStreamReady(true);
          setStatusLabel('live');
          void video.play().catch(() => {});
        };
      }
    };

    attach();

    latencyTimer = setInterval(() => {
      const hls = hlsRef.current;
      if (!hls) return;
      if (typeof hls.latency === 'number' && Number.isFinite(hls.latency) && hls.latency >= 0) {
        setLatencySec(hls.latency);
      } else if (hls.playingDate instanceof Date) {
        const diff = (Date.now() - hls.playingDate.getTime()) / 1000;
        if (diff >= 0 && diff < 60) {
          setLatencySec(diff);
        }
      }
    }, 500);

    return () => {
      destroyed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (latencyTimer) clearInterval(latencyTimer);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [slug, liveFromWs]);

  const isLive = streamReady || liveFromWs;

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-black">
      <div className="relative aspect-video w-full bg-zinc-950">
        <video
          ref={videoRef}
          data-testid="live-video"
          className="h-full w-full object-contain"
          playsInline
          autoPlay
          muted
          controls
        />

        {/* Top-left Live/Offline & LL-HLS latency overlay */}
        <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2">
          <span
            data-testid="stream-status-badge"
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold tracking-wide backdrop-blur ${
              isLive
                ? 'bg-red-500/90 text-white'
                : 'bg-zinc-900/85 text-zinc-300 ring-1 ring-zinc-700'
            }`}
          >
            <Radio className={`h-3 w-3 ${isLive ? 'animate-pulse' : ''}`} />
            {isLive ? 'LIVE' : statusLabel === 'connecting' ? 'CONNECTING' : 'OFFLINE'}
          </span>

          {isLive && latencySec !== null && (
            <span
              data-testid="live-latency-badge"
              className="inline-flex items-center gap-1 rounded-full bg-zinc-950/80 px-2.5 py-1 font-mono text-xs text-emerald-300 ring-1 ring-zinc-700/80 backdrop-blur"
            >
              <Clock className="h-3 w-3" />
              ~{latencySec.toFixed(1)}s LL-HLS
            </span>
          )}
        </div>

        {/* Unmute convenience toggle */}
        {streamReady && (
          <button
            type="button"
            onClick={toggleMute}
            className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-md bg-zinc-950/80 px-2.5 py-1 text-xs text-zinc-200 ring-1 ring-zinc-700/80 backdrop-blur hover:bg-zinc-800"
          >
            {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
            {muted ? 'Muted' : 'Sound on'}
          </button>
        )}

        {!streamReady && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/75 p-6 text-center">
            <Radio className="h-8 w-8 text-zinc-600" />
            <p className="mt-3 text-sm font-medium text-zinc-300">
              {liveFromWs ? 'Stream is live — buffering LL-HLS...' : 'Channel is currently offline'}
            </p>
            <p className="mt-1 font-mono text-xs text-zinc-500">
              Waiting for RTMP publish on live/{slug}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
