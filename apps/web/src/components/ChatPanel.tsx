'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Send, Users, Wifi, WifiOff, AlertTriangle } from 'lucide-react';
import type { ChatEntry } from '@contracts/ws-protocol';
import type { WsConnectionState } from '@/hooks/useEdgeSocket';

interface ChatPanelProps {
  room: string;
  connectionState: WsConnectionState;
  viewers: number;
  messages: ChatEntry[];
  isAuthenticated: boolean;
  displayName?: string;
  rateLimitUntilMs: number;
  lastError: string | null;
  onSendChat: (text: string) => boolean;
}

export function ChatPanel({
  room,
  connectionState,
  viewers,
  messages,
  isAuthenticated,
  displayName,
  rateLimitUntilMs,
  lastError,
  onSendChat,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const rateLimitedRemainingMs = Math.max(0, rateLimitUntilMs - nowMs);

  useEffect(() => {
    if (rateLimitUntilMs <= Date.now()) return;
    setNowMs(Date.now());
    const id = setInterval(() => {
      const n = Date.now();
      setNowMs(n);
      if (n >= rateLimitUntilMs) clearInterval(id);
    }, 200);
    return () => clearInterval(id);
  }, [rateLimitUntilMs]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || rateLimitedRemainingMs > 0) return;
    if (onSendChat(draft)) {
      setDraft('');
    }
  };

  return (
    <section className="flex h-[540px] flex-col rounded-xl border border-zinc-800 bg-[#0d1117] lg:h-[620px]">
      <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Live Chat</h2>
          <p className="font-mono text-[11px] text-zinc-500">room: {room}</p>
        </div>

        <div className="flex items-center gap-2">
          <span
            data-testid="chat-viewer-count"
            className="inline-flex items-center gap-1 rounded-full bg-zinc-900 px-2.5 py-1 font-mono text-xs text-zinc-200 ring-1 ring-zinc-800"
          >
            <Users className="h-3.5 w-3.5 text-emerald-400" />
            {viewers}
          </span>
          <span
            data-testid="ws-connection-state"
            title={`WebSocket: ${connectionState}`}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium ${
              connectionState === 'connected'
                ? 'bg-emerald-500/10 text-emerald-300'
                : 'bg-amber-500/10 text-amber-300'
            }`}
          >
            {connectionState === 'connected' ? (
              <Wifi className="h-3 w-3" />
            ) : (
              <WifiOff className="h-3 w-3" />
            )}
            {connectionState}
          </span>
        </div>
      </div>

      {/* Message list */}
      <div
        data-testid="chat-messages"
        className="flex-1 space-y-2 overflow-y-auto px-4 py-3 text-sm"
      >
        {messages.length === 0 ? (
          <p className="py-8 text-center text-xs text-zinc-500">
            No messages yet. History keeps the latest 50 messages in RAM.
          </p>
        ) : (
          messages.map((m) => (
            <div key={m.id} className="break-words leading-5">
              <span className="font-semibold text-emerald-400">{m.displayName}</span>
              <span className="mx-1.5 text-zinc-600">·</span>
              <span className="text-zinc-200">{m.text}</span>
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>

      {/* Rate limit / error feedback */}
      {rateLimitedRemainingMs > 0 && (
        <div
          data-testid="rate-limit-banner"
          className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Slow down — rate limited ({(rateLimitedRemainingMs / 1000).toFixed(1)}s)
        </div>
      )}

      {lastError && (
        <div className="mx-3 mb-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-200">
          {lastError}
        </div>
      )}

      {/* Composer */}
      <div className="border-t border-zinc-800 p-3">
        {isAuthenticated ? (
          <form onSubmit={handleSubmit} className="flex gap-2">
            <input
              data-testid="chat-input"
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={500}
              placeholder={`Chat as ${displayName ?? 'user'}...`}
              disabled={connectionState !== 'connected' || rateLimitedRemainingMs > 0}
              className="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
            />
            <button
              data-testid="chat-send-btn"
              type="submit"
              disabled={
                !draft.trim() || connectionState !== 'connected' || rateLimitedRemainingMs > 0
              }
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-40"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        ) : (
          <div
            data-testid="guest-chat-prompt"
            className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-400"
          >
            <span>Viewing as guest (read-only)</span>
            <Link href="/studio" className="font-semibold text-emerald-400 hover:underline">
              Sign in to chat
            </Link>
          </div>
        )}
      </div>
    </section>
  );
}
