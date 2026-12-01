import Link from 'next/link';
import { Radio, Gauge, DollarSign, ShieldCheck, ArrowRight } from 'lucide-react';

export default function HomePage() {
  return (
    <div className="mx-auto max-w-4xl py-10">
      <div className="rounded-2xl border border-zinc-800 bg-[#0d1117] p-8 sm:p-10">
        <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
          <Radio className="h-3.5 w-3.5" />
          Rust Realtime Edge · MediaMTX LL-HLS · Transparent Egress Cost
        </div>

        <h1 className="mt-5 text-3xl font-bold tracking-tight text-white sm:text-4xl">
          Resource-efficient livestreaming with live bandwidth cost transparency.
        </h1>

        <p className="mt-4 max-w-2xl text-sm leading-6 text-zinc-400 sm:text-base">
          EdgeCast separates the control plane (NestJS + PostgreSQL + Redis) from a low-footprint
          Rust realtime edge (ingest auth hook, zero-copy WebSocket hub with backpressure, and live
          MediaMTX telemetry) so viewers and streamers see real egress bytes and estimated Cloud CDN
          vs self-hosted VPS economics in real time.
        </p>

        <div className="mt-7 flex flex-wrap gap-3">
          <Link
            href="/c/demo"
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400"
          >
            Watch Demo Stream
            <ArrowRight className="h-4 w-4" />
          </Link>
          <Link
            href="/studio"
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-5 py-2.5 text-sm font-semibold text-zinc-100 transition hover:bg-zinc-800"
          >
            Open Studio Dashboard
          </Link>
        </div>

        <div className="mt-10 grid gap-4 border-t border-zinc-800 pt-8 sm:grid-cols-3">
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-4">
            <Gauge className="h-5 w-5 text-emerald-400" />
            <h2 className="mt-3 text-sm font-semibold text-white">Rust Realtime Hub</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">
              4 KiB socket buffers, zero-copy Utf8Bytes fan-out, GCRA rate limiting, and automatic
              slow-consumer eviction.
            </p>
          </div>

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-4">
            <DollarSign className="h-5 w-5 text-amber-400" />
            <h2 className="mt-3 text-sm font-semibold text-white">Real Bytes, Clear Cost</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">
              Measures true HTTP HLS egress from MediaMTX and models CloudFront tiers vs self-host
              VPS economics live.
            </p>
          </div>

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-4">
            <ShieldCheck className="h-5 w-5 text-sky-400" />
            <h2 className="mt-3 text-sm font-semibold text-white">Instant Key Revocation</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">
              SHA-256 stream keys cached in Redis with fail-closed ingest hook and sub-second RTMP
              kick on key rotate.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
