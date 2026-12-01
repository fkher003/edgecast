'use client';

import { FormEvent, useEffect, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Copy,
  Check,
  RefreshCw,
  KeyRound,
  Radio,
  ExternalLink,
  ChevronDown,
  ChevronRight,
  Plus,
} from 'lucide-react';
import {
  ApiError,
  type CreatedStreamKey,
  controlPlaneApi,
} from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { RTMP_INGEST_URL } from '@/lib/config';
import { formatBytes, formatUsd } from '@/lib/cost';
import { useEdgeSocket } from '@/hooks/useEdgeSocket';
import { BitrateChart } from '@/components/BitrateChart';
import { CostPanel } from '@/components/CostPanel';

export default function StudioPage() {
  const { accessToken, user, channel, loading, login, register, setChannel } = useAuth();
  const queryClient = useQueryClient();

  // Auth form state
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('demo@edgecast.local');
  const [password, setPassword] = useState('demo1234!');
  const [displayName, setDisplayName] = useState('');
  const [slug, setSlug] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  // Channel title editing
  const [titleDraft, setTitleDraft] = useState('');
  const [titleSaved, setTitleSaved] = useState(false);

  // Show-once newly generated key
  const [revealedKey, setRevealedKey] = useState<CreatedStreamKey | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Expanded session row for per-minute metrics
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (channel?.title) {
      setTitleDraft(channel.title);
    }
  }, [channel?.title]);

  const ws = useEdgeSocket(channel?.slug, accessToken, 'studio');

  const keysQuery = useQuery({
    queryKey: ['stream-keys', accessToken],
    queryFn: () => controlPlaneApi.listStreamKeys(accessToken!),
    enabled: Boolean(accessToken),
  });

  const sessionsQuery = useQuery({
    queryKey: ['sessions', accessToken],
    queryFn: () => controlPlaneApi.listSessions(accessToken!),
    enabled: Boolean(accessToken),
    refetchInterval: 10_000,
  });

  const sessionMetricsQuery = useQuery({
    queryKey: ['session-metrics', selectedSessionId, accessToken],
    queryFn: () => controlPlaneApi.getSessionMetrics(accessToken!, selectedSessionId!),
    enabled: Boolean(accessToken && selectedSessionId),
  });

  const updateTitleMutation = useMutation({
    mutationFn: (newTitle: string) => controlPlaneApi.updateMyChannel(accessToken!, newTitle),
    onSuccess: (updated) => {
      setChannel(updated);
      setTitleSaved(true);
      setTimeout(() => setTitleSaved(false), 2000);
    },
  });

  const createKeyMutation = useMutation({
    mutationFn: () => controlPlaneApi.createStreamKey(accessToken!),
    onSuccess: (created) => {
      setRevealedKey(created);
      void queryClient.invalidateQueries({ queryKey: ['stream-keys'] });
    },
  });

  const rotateKeyMutation = useMutation({
    mutationFn: () => controlPlaneApi.rotateStreamKey(accessToken!),
    onSuccess: (created) => {
      setRevealedKey(created);
      void queryClient.invalidateQueries({ queryKey: ['stream-keys'] });
    },
  });

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthSubmitting(true);
    try {
      if (authMode === 'login') {
        await login(email, password);
      } else {
        await register({
          email,
          password,
          displayName,
          slug: slug.trim() || undefined,
        });
      }
    } catch (err) {
      setAuthError(err instanceof ApiError ? err.message : 'Authentication failed');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleCopy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins
    }
  };

  if (loading) {
    return (
      <div className="py-16 text-center text-sm text-zinc-400">Checking session...</div>
    );
  }

  if (!user || !accessToken || !channel) {
    return (
      <div className="mx-auto max-w-md py-8">
        <div className="rounded-2xl border border-zinc-800 bg-[#0d1117] p-6 sm:p-8">
          <h1 className="text-xl font-bold text-white">EdgeCast Studio</h1>
          <p className="mt-1 text-xs text-zinc-400">
            Manage stream keys, inspect real-time bitrate &amp; bandwidth costs, and chat.
          </p>

          <div className="mt-5 grid grid-cols-2 rounded-lg border border-zinc-800 bg-zinc-950 p-1 text-xs font-medium">
            <button
              type="button"
              onClick={() => {
                setAuthMode('login');
                setAuthError(null);
              }}
              className={`rounded-md py-1.5 transition ${
                authMode === 'login' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('register');
                setEmail('');
                setPassword('');
                setAuthError(null);
              }}
              className={`rounded-md py-1.5 transition ${
                authMode === 'register'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Create account
            </button>
          </div>

          <form onSubmit={handleAuthSubmit} className="mt-5 space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-zinc-300">Email</label>
              <input
                data-testid="auth-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-300">Password</label>
              <input
                data-testid="auth-password"
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {authMode === 'register' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-zinc-300">Display name</label>
                  <input
                    data-testid="auth-display-name"
                    type="text"
                    required
                    minLength={2}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Alice"
                    className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-300">
                    Channel slug (optional)
                  </label>
                  <input
                    data-testid="auth-slug"
                    type="text"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                    placeholder="alice-live"
                    className="mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              </>
            )}

            {authError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {authError}
              </div>
            )}

            <button
              data-testid="auth-submit"
              type="submit"
              disabled={authSubmitting}
              className="w-full rounded-lg bg-emerald-500 py-2 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              {authSubmitting
                ? 'Please wait...'
                : authMode === 'login'
                  ? 'Sign in to Studio'
                  : 'Create account & channel'}
            </button>
          </form>

          {authMode === 'login' && (
            <p className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 font-mono text-[11px] text-zinc-400">
              Demo seed: demo@edgecast.local / demo1234!
            </p>
          )}
        </div>
      </div>
    );
  }

  const obsStreamKeySample = revealedKey
    ? `${channel.slug}?key=${revealedKey.key}`
    : `${channel.slug}?key=<your_stream_key>`;

  return (
    <div className="space-y-6">
      {/* Studio header + title editor */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-[#0d1117] p-5">
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                ws.live
                  ? 'bg-red-500/90 text-white'
                  : 'bg-zinc-800 text-zinc-300'
              }`}
            >
              <Radio className={`h-3 w-3 ${ws.live ? 'animate-pulse' : ''}`} />
              {ws.live ? 'LIVE' : 'OFFLINE'}
            </span>
            <span className="font-mono text-xs text-zinc-400">live/{channel.slug}</span>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (titleDraft.trim()) updateTitleMutation.mutate(titleDraft.trim());
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              data-testid="channel-title-input"
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              maxLength={120}
              className="w-72 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-sm font-medium text-white focus:border-emerald-500 focus:outline-none sm:w-96"
            />
            <button
              type="submit"
              disabled={updateTitleMutation.isPending}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
            >
              {titleSaved ? 'Saved!' : 'Save title'}
            </button>
          </form>
        </div>

        <Link
          href={`/c/${channel.slug}`}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400"
        >
          Open Watch Page
          <ExternalLink className="h-3.5 w-3.5" />
        </Link>
      </div>

      {/* Live Bitrate Chart + Cost Summary */}
      <div className="grid gap-5 lg:grid-cols-2">
        <BitrateChart series={ws.telemetrySeries} />
        <CostPanel telemetry={ws.telemetry} viewers={ws.viewers} />
      </div>

      {/* Stream Keys & OBS Setup */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-xl border border-zinc-800 bg-[#0d1117] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">Stream Keys</h2>
            </div>

            <div className="flex items-center gap-2">
              <button
                data-testid="create-key-btn"
                type="button"
                onClick={() => createKeyMutation.mutate()}
                disabled={createKeyMutation.isPending}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
              >
                <Plus className="h-3.5 w-3.5" />
                New key
              </button>
              <button
                data-testid="rotate-key-btn"
                type="button"
                onClick={() => rotateKeyMutation.mutate()}
                disabled={rotateKeyMutation.isPending}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Rotate key
              </button>
            </div>
          </div>

          <p className="mt-1.5 text-xs text-zinc-400">
            Keys are SHA-256 hashed in PostgreSQL &amp; cached in Redis. Rotating immediately kicks
            any active RTMP publisher.
          </p>

          {/* Show-once plaintext banner */}
          {revealedKey && (
            <div
              data-testid="revealed-stream-key"
              className="mt-4 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-300">
                  New Stream Key (shown once — copy now!)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy('plaintext', revealedKey.key)}
                  className="inline-flex items-center gap-1 rounded bg-emerald-500 px-2 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400"
                >
                  {copiedField === 'plaintext' ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedField === 'plaintext' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <code className="mt-2 block break-all rounded bg-zinc-950/90 px-2.5 py-1.5 font-mono text-xs text-emerald-200">
                {revealedKey.key}
              </code>
            </div>
          )}

          {/* Existing key prefixes */}
          <div className="mt-4 space-y-2">
            {(keysQuery.data ?? []).length === 0 ? (
              <p className="text-xs text-zinc-500">No stream keys yet. Click Rotate or New key.</p>
            ) : (
              (keysQuery.data ?? []).map((k) => (
                <div
                  key={k.id}
                  className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-mono text-zinc-100">{k.keyPrefix}••••••••</span>
                    <span className="ml-2 text-[11px] text-zinc-500">
                      created {new Date(k.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      k.revokedAt
                        ? 'bg-zinc-800 text-zinc-500'
                        : 'bg-emerald-500/15 text-emerald-300'
                    }`}
                  >
                    {k.revokedAt ? 'Revoked' : 'Active'}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>

        {/* OBS Quick Setup */}
        <section className="rounded-xl border border-zinc-800 bg-[#0d1117] p-5">
          <h2 className="text-sm font-semibold text-white">OBS Studio / FFmpeg Quick Setup</h2>
          <p className="mt-1 text-xs text-zinc-400">
            Passthrough H.264 + AAC (no server transcode). Set Keyframe Interval = 1s for LL-HLS.
          </p>

          <div className="mt-4 space-y-3 text-xs">
            <div>
              <div className="flex items-center justify-between text-zinc-400">
                <span>OBS Server URL</span>
                <button
                  type="button"
                  onClick={() => void handleCopy('server', RTMP_INGEST_URL)}
                  className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                >
                  {copiedField === 'server' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  Copy
                </button>
              </div>
              <code className="mt-1 block rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-zinc-200">
                {RTMP_INGEST_URL}
              </code>
            </div>

            <div>
              <div className="flex items-center justify-between text-zinc-400">
                <span>OBS Stream Key</span>
                <button
                  type="button"
                  onClick={() => void handleCopy('obskey', obsStreamKeySample)}
                  className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                >
                  {copiedField === 'obskey' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  Copy
                </button>
              </div>
              <code className="mt-1 block break-all rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-zinc-200">
                {obsStreamKeySample}
              </code>
            </div>

            <div>
              <div className="text-zinc-400">Or simulate locally (no OBS needed):</div>
              <code className="mt-1 block rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-[11px] text-zinc-300">
                ./scripts/simulate-stream.ps1 -Slug {channel.slug} -Key &lt;your_stream_key&gt;
              </code>
            </div>
          </div>
        </section>
      </div>

      {/* Session History */}
      <section className="rounded-xl border border-zinc-800 bg-[#0d1117] p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">Session History</h2>
          <span className="text-xs text-zinc-500">Click a session to inspect per-minute metrics</span>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table data-testid="sessions-table" className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 text-zinc-400">
              <tr>
                <th className="py-2 pr-3 font-medium">Started</th>
                <th className="py-2 pr-3 font-medium">Status</th>
                <th className="py-2 pr-3 font-medium">Peak Viewers</th>
                <th className="py-2 pr-3 font-medium">Ingest</th>
                <th className="py-2 pr-3 font-medium">HLS Egress</th>
                <th className="py-2 pr-3 font-medium">Est. CDN</th>
                <th className="py-2 font-medium">Est. Self-Host</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {(sessionsQuery.data ?? []).length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-zinc-500">
                    No sessions recorded yet. Start streaming to see metrics here.
                  </td>
                </tr>
              ) : (
                (sessionsQuery.data ?? []).map((s) => {
                  const isOpen = selectedSessionId === s.id;
                  return (
                    <tr
                      key={s.id}
                      onClick={() => setSelectedSessionId(isOpen ? null : s.id)}
                      className="cursor-pointer transition hover:bg-zinc-900/70"
                    >
                      <td className="py-2.5 pr-3 font-mono text-zinc-200">
                        <span className="inline-flex items-center gap-1">
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
                          )}
                          {new Date(s.startedAt).toLocaleString()}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            s.endedAt
                              ? 'bg-zinc-800 text-zinc-400'
                              : 'bg-red-500/20 text-red-300'
                          }`}
                        >
                          {s.endedAt ? 'Ended' : 'LIVE'}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 font-mono">{s.peakViewers}</td>
                      <td className="py-2.5 pr-3 font-mono text-sky-300">
                        {formatBytes(s.ingestBytes)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-emerald-300">
                        {formatBytes(s.egressBytes)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-amber-300">
                        {formatUsd(s.estCostCdnUsd)}
                      </td>
                      <td className="py-2.5 font-mono text-emerald-300">
                        {formatUsd(s.estCostSelfhostUsd)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Selected session minute-by-minute details */}
        {selectedSessionId && (
          <div
            data-testid="session-metrics-detail"
            className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/80 p-4"
          >
            <div className="mb-2 text-xs font-semibold text-zinc-200">
              Per-minute metrics · session {selectedSessionId.slice(0, 8)}
            </div>
            {sessionMetricsQuery.isLoading ? (
              <p className="text-xs text-zinc-500">Loading metrics...</p>
            ) : (sessionMetricsQuery.data?.metrics ?? []).length === 0 ? (
              <p className="text-xs text-zinc-500">
                No per-minute buckets persisted yet (emitted every 60s during live streams).
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-xs">
                  <thead className="text-zinc-500">
                    <tr>
                      <th className="py-1 pr-4">Bucket</th>
                      <th className="py-1 pr-4">Ingest</th>
                      <th className="py-1 pr-4">HLS Egress</th>
                      <th className="py-1">Viewers</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/60">
                    {sessionMetricsQuery.data!.metrics.map((m) => (
                      <tr key={m.minute}>
                        <td className="py-1 pr-4 text-zinc-300">
                          {new Date(m.minute).toLocaleTimeString()}
                        </td>
                        <td className="py-1 pr-4 text-sky-300">{formatBytes(m.ingestBytes)}</td>
                        <td className="py-1 pr-4 text-emerald-300">{formatBytes(m.egressBytes)}</td>
                        <td className="py-1 text-zinc-200">{m.viewers}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
