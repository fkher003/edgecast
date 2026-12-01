'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { controlPlaneApi } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useEdgeSocket } from '@/hooks/useEdgeSocket';
import { HlsPlayer } from '@/components/HlsPlayer';
import { ChatPanel } from '@/components/ChatPanel';
import { CostPanel } from '@/components/CostPanel';

export default function WatchChannelPage() {
  const params = useParams<{ slug: string }>();
  const slug = String(params?.slug ?? 'demo').toLowerCase();
  const { accessToken, user } = useAuth();

  const { data: channel, isError } = useQuery({
    queryKey: ['channel', slug],
    queryFn: () => controlPlaneApi.getPublicChannel(slug),
  });

  const ws = useEdgeSocket(slug, accessToken, 'watch');

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
      <div className="space-y-4">
        <HlsPlayer slug={slug} liveFromWs={ws.live} />

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#0d1117] px-4 py-3">
          <div>
            <h1 className="text-lg font-semibold text-white">
              {channel?.title ?? (isError ? `Channel /${slug}` : 'Loading channel...')}
            </h1>
            <p className="text-xs text-zinc-400">
              {channel?.ownerDisplayName ? `Hosted by ${channel.ownerDisplayName} · ` : ''}
              <span className="font-mono text-zinc-500">live/{slug}</span>
            </p>
          </div>
        </div>

        <CostPanel telemetry={ws.telemetry} viewers={ws.viewers} />
      </div>

      <ChatPanel
        room={slug}
        connectionState={ws.connectionState}
        viewers={ws.viewers}
        messages={ws.messages}
        isAuthenticated={Boolean(accessToken && user)}
        displayName={user?.displayName}
        rateLimitUntilMs={ws.rateLimitUntilMs}
        lastError={ws.lastError}
        onSendChat={ws.sendChat}
      />
    </div>
  );
}
