'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, DollarSign, Sliders, Server, Cloud } from 'lucide-react';
import { fetchPricing } from '@/lib/api';
import {
  calculateCdnCostUsd,
  calculateSelfhostCostUsd,
  formatGb,
  formatUsd,
  projectedGbPerHour,
} from '@/lib/cost';
import type { TelemetrySnapshot } from '@/hooks/useEdgeSocket';

interface CostPanelProps {
  telemetry: TelemetrySnapshot | null;
  viewers: number;
}

export function CostPanel({ telemetry, viewers }: CostPanelProps) {
  const { data: pricing } = useQuery({
    queryKey: ['pricing'],
    queryFn: fetchPricing,
    staleTime: 60_000,
  });

  const [selectedCdnKey, setSelectedCdnKey] = useState<string>('');
  const [selectedSelfKey, setSelectedSelfKey] = useState<string>('');
  const [projectedViewers, setProjectedViewers] = useState<number>(1000);

  const cdnKey = selectedCdnKey || pricing?.default_cdn_profile || '';
  const selfKey = selectedSelfKey || pricing?.default_selfhost_profile || '';

  const cdnProfile = cdnKey ? pricing?.cdn_profiles[cdnKey] : undefined;
  const selfProfile = selfKey ? pricing?.selfhost_profiles[selfKey] : undefined;

  // Use real live ingest bitrate when streaming, or 2.5 Mbps reference when offline
  const effectiveBitrateMbps =
    telemetry && telemetry.ingestKbps > 100 ? telemetry.ingestKbps / 1000 : 2.5;

  const projection = useMemo(() => {
    const gbPerHr = projectedGbPerHour(effectiveBitrateMbps, projectedViewers);
    const cdnPerHr = cdnProfile ? calculateCdnCostUsd(gbPerHr, cdnProfile) : 0;
    const selfPerHr = selfProfile ? calculateSelfhostCostUsd(gbPerHr, 1, selfProfile) : 0;
    return { gbPerHr, cdnPerHr, selfPerHr };
  }, [effectiveBitrateMbps, projectedViewers, cdnProfile, selfProfile]);

  const liveCdnCost = telemetry?.estCostCdnUsd ?? 0;
  const liveSelfCost = telemetry?.estCostSelfhostUsd ?? 0;

  return (
    <section
      data-testid="cost-panel"
      className="rounded-xl border border-zinc-800 bg-[#0d1117] p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <DollarSign className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-white">
            Live Telemetry &amp; Bandwidth Cost Transparency
          </h2>
        </div>
        <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2.5 py-0.5 text-[11px] text-zinc-400">
          Estimated · Real MediaMTX bytes
          {cdnProfile ? ` · Verified ${cdnProfile.verified_at}` : ''}
        </span>
      </div>

      {/* Live metrics row */}
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
          <div className="text-[11px] uppercase tracking-wider text-zinc-500">Viewers</div>
          <div data-testid="telemetry-viewers" className="mt-1 font-mono text-lg font-semibold text-white">
            {viewers}
          </div>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
          <div className="flex items-center gap-1 text-[11px] uppercase tracking-wider text-zinc-500">
            <Activity className="h-3 w-3 text-sky-400" /> Ingest
          </div>
          <div data-testid="telemetry-ingest" className="mt-1 font-mono text-lg font-semibold text-sky-300">
            {telemetry ? `${Math.round(telemetry.ingestKbps)} kbps` : '0 kbps'}
          </div>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
          <div className="flex items-center gap-1 text-[11px] uppercase tracking-wider text-zinc-500">
            <Activity className="h-3 w-3 text-emerald-400" /> HLS Egress
          </div>
          <div data-testid="telemetry-egress" className="mt-1 font-mono text-lg font-semibold text-emerald-300">
            {telemetry ? `${Math.round(telemetry.egressKbps)} kbps` : '0 kbps'}
          </div>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
          <div className="text-[11px] uppercase tracking-wider text-zinc-500">Session Egress</div>
          <div data-testid="telemetry-egress-gb" className="mt-1 font-mono text-lg font-semibold text-white">
            {formatGb(telemetry?.egressGb ?? 0)}
          </div>
        </div>
      </div>

      {/* Live session cost comparison */}
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3.5">
          <div className="flex items-center justify-between text-xs text-amber-300">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Cloud className="h-3.5 w-3.5" />
              Cloud CDN (Estimated)
            </span>
            <span className="font-mono text-[11px] text-amber-200/70">pay-per-GB</span>
          </div>
          <div
            data-testid="live-cost-cdn"
            className="mt-1.5 font-mono text-2xl font-bold text-amber-300"
          >
            {formatUsd(liveCdnCost)}
          </div>
          <p className="mt-1 text-[11px] text-zinc-400">
            {cdnProfile?.label ?? 'AWS CloudFront (US/EU On-Demand)'}
          </p>
        </div>

        <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-3.5">
          <div className="flex items-center justify-between text-xs text-emerald-300">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Server className="h-3.5 w-3.5" />
              Self-Host VPS (Estimated)
            </span>
            <span className="font-mono text-[11px] text-emerald-200/70">compute + overage</span>
          </div>
          <div
            data-testid="live-cost-selfhost"
            className="mt-1.5 font-mono text-2xl font-bold text-emerald-300"
          >
            {formatUsd(liveSelfCost)}
          </div>
          <p className="mt-1 text-[11px] text-zinc-400">
            {selfProfile?.label ?? 'Hetzner Cloud EU VPS (20 TB incl.)'}
          </p>
        </div>
      </div>

      {/* What-if N viewers projection slider */}
      <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
            <Sliders className="h-3.5 w-3.5 text-emerald-400" />
            Scale Projection (1 hour @ {effectiveBitrateMbps.toFixed(2)} Mbps)
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {pricing && (
              <>
                <select
                  aria-label="CDN profile"
                  value={cdnKey}
                  onChange={(e) => setSelectedCdnKey(e.target.value)}
                  className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
                >
                  {Object.entries(pricing.cdn_profiles).map(([k, p]) => (
                    <option key={k} value={k}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Self-host profile"
                  value={selfKey}
                  onChange={(e) => setSelectedSelfKey(e.target.value)}
                  className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
                >
                  {Object.entries(pricing.selfhost_profiles).map(([k, p]) => (
                    <option key={k} value={k}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
        </div>

        <div className="mt-3 flex items-center gap-4">
          <input
            data-testid="projection-slider"
            type="range"
            min={10}
            max={10000}
            step={10}
            value={projectedViewers}
            onChange={(e) => setProjectedViewers(Number(e.target.value))}
            className="h-2 flex-1 cursor-pointer accent-emerald-500"
          />
          <span
            data-testid="projection-viewers-label"
            className="w-28 text-right font-mono text-sm font-semibold text-white"
          >
            {projectedViewers.toLocaleString()} viewers
          </span>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
          <div className="rounded bg-zinc-900/90 p-2.5">
            <div className="text-zinc-500">Projected Egress / hr</div>
            <div className="mt-0.5 font-mono font-semibold text-zinc-100">
              {formatGb(projection.gbPerHr)}
            </div>
          </div>
          <div className="rounded bg-zinc-900/90 p-2.5">
            <div className="text-zinc-500">Cloud CDN / hr</div>
            <div
              data-testid="projected-cdn-cost"
              className="mt-0.5 font-mono font-semibold text-amber-300"
            >
              {formatUsd(projection.cdnPerHr)}
            </div>
          </div>
          <div className="rounded bg-zinc-900/90 p-2.5">
            <div className="text-zinc-500">Self-Host / hr</div>
            <div
              data-testid="projected-selfhost-cost"
              className="mt-0.5 font-mono font-semibold text-emerald-300"
            >
              {formatUsd(projection.selfPerHr)}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
