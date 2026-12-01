'use client';

import { useEffect, useRef } from 'react';
import type uPlot from 'uplot';
import type { TelemetrySnapshot } from '@/hooks/useEdgeSocket';

interface BitrateChartProps {
  series: TelemetrySnapshot[];
}

export function BitrateChart({ series }: BitrateChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let destroyed = false;
    let resizeObserver: ResizeObserver | null = null;

    void import('uplot').then(({ default: UPlot }) => {
      if (destroyed || !containerRef.current) return;

      const width = Math.max(280, containerRef.current.clientWidth);
      const opts: uPlot.Options = {
        width,
        height: 220,
        cursor: { drag: { x: false, y: false } },
        scales: {
          x: { time: true },
          y: { auto: true, range: (_u, _min, max) => [0, Math.max(100, max * 1.15)] },
        },
        axes: [
          {
            stroke: '#71717a',
            grid: { stroke: 'rgba(63,63,70,0.35)', width: 1 },
            ticks: { stroke: '#3f3f46' },
          },
          {
            stroke: '#71717a',
            grid: { stroke: 'rgba(63,63,70,0.35)', width: 1 },
            ticks: { stroke: '#3f3f46' },
            values: (_u, vals) => vals.map((v) => `${Math.round(v)}k`),
          },
        ],
        series: [
          {},
          {
            label: 'Ingest (kbps)',
            stroke: '#38bdf8',
            width: 2,
            fill: 'rgba(56, 189, 248, 0.10)',
          },
          {
            label: 'HLS Egress (kbps)',
            stroke: '#34d399',
            width: 2,
            fill: 'rgba(52, 211, 153, 0.10)',
          },
        ],
      };

      const nowSec = Math.floor(Date.now() / 1000);
      const initialData: uPlot.AlignedData = [
        [nowSec - 2, nowSec],
        [0, 0],
        [0, 0],
      ];

      const chart = new UPlot(opts, initialData, containerRef.current);
      plotRef.current = chart;

      resizeObserver = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width;
        if (w && w > 100 && plotRef.current) {
          plotRef.current.setSize({ width: Math.floor(w), height: 220 });
        }
      });
      resizeObserver.observe(containerRef.current);
    });

    return () => {
      destroyed = true;
      resizeObserver?.disconnect();
      if (plotRef.current) {
        plotRef.current.destroy();
        plotRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const chart = plotRef.current;
    if (!chart || series.length === 0) return;

    const timestamps = series.map((p) => p.tsMs / 1000);
    const ingest = series.map((p) => p.ingestKbps);
    const egress = series.map((p) => p.egressKbps);

    // Ensure at least 2 points for clean rendering on first sample
    if (timestamps.length === 1) {
      chart.setData([
        [timestamps[0] - 2, timestamps[0]],
        [ingest[0], ingest[0]],
        [egress[0], egress[0]],
      ]);
    } else {
      chart.setData([timestamps, ingest, egress]);
    }
  }, [series]);

  return (
    <div className="rounded-xl border border-zinc-800 bg-[#0d1117] p-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-white">Realtime Bitrate (uPlot)</h3>
        <span className="font-mono text-xs text-zinc-400">
          {series.length > 0 ? `${series.length} samples (2s tick)` : 'Waiting for live telemetry...'}
        </span>
      </div>
      <div ref={containerRef} data-testid="uplot-chart" className="w-full overflow-hidden" />
    </div>
  );
}
