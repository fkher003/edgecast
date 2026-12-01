'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ChatEntry,
  ClientMessage,
  ServerMessage,
  WsTopic,
} from '@contracts/ws-protocol';
import { EDGE_WS_URL } from '@/lib/config';

export type WsConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface TelemetrySnapshot {
  ingestKbps: number;
  egressKbps: number;
  egressGb: number;
  estCostCdnUsd: number;
  estCostSelfhostUsd: number;
  viewers: number;
  tsMs: number;
}

const MAX_TELEMETRY_POINTS = 60;
const MAX_CHAT_MESSAGES = 200;

export function useEdgeSocket(
  room: string | null | undefined,
  accessToken: string | null,
  topic: WsTopic = 'watch',
) {
  const [connectionState, setConnectionState] = useState<WsConnectionState>('disconnected');
  const [viewers, setViewers] = useState(0);
  const [live, setLive] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [telemetrySeries, setTelemetrySeries] = useState<TelemetrySnapshot[]>([]);
  const [rateLimitUntilMs, setRateLimitUntilMs] = useState<number>(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [authedAs, setAuthedAs] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef<string | null>(accessToken);
  tokenRef.current = accessToken;

  const sendRaw = useCallback((msg: ClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, []);

  // Re-authenticate on an already-open socket if user logs in / refreshes JWT
  useEffect(() => {
    if (accessToken && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'auth', token: accessToken } satisfies ClientMessage));
    }
    if (!accessToken) {
      setAuthedAs(null);
    }
  }, [accessToken]);

  useEffect(() => {
    if (!room) {
      setConnectionState('disconnected');
      return;
    }

    let cancelled = false;
    let attempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (cancelled) return;
      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      const ws = new WebSocket(EDGE_WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        attempt = 0;
        setConnectionState('connected');
        setLastError(null);

        if (tokenRef.current) {
          ws.send(JSON.stringify({ type: 'auth', token: tokenRef.current } satisfies ClientMessage));
        }
        ws.send(JSON.stringify({ type: 'join', room, topic } satisfies ClientMessage));
      };

      ws.onmessage = (ev) => {
        let parsed: ServerMessage;
        try {
          parsed = JSON.parse(String(ev.data)) as ServerMessage;
        } catch {
          return;
        }

        switch (parsed.type) {
          case 'auth_ok':
            setAuthedAs(parsed.displayName);
            setLastError(null);
            break;

          case 'joined':
            setViewers(parsed.viewers);
            setLive(parsed.live);
            setStartedAt(parsed.startedAt ?? null);
            setMessages(parsed.history);
            break;

          case 'chat':
            setMessages((prev) => {
              if (prev.some((m) => m.id === parsed.id)) return prev;
              const next = [...prev, parsed];
              return next.length > MAX_CHAT_MESSAGES
                ? next.slice(next.length - MAX_CHAT_MESSAGES)
                : next;
            });
            break;

          case 'viewers':
            setViewers(parsed.count);
            break;

          case 'stream_status':
            setLive(parsed.live);
            setStartedAt(parsed.startedAt ?? null);
            if (!parsed.live) {
              setTelemetry(null);
            }
            break;

          case 'telemetry': {
            const snap: TelemetrySnapshot = {
              ingestKbps: parsed.ingestKbps,
              egressKbps: parsed.egressKbps,
              egressGb: parsed.egressGb,
              estCostCdnUsd: parsed.estCostCdnUsd,
              estCostSelfhostUsd: parsed.estCostSelfhostUsd,
              viewers: parsed.viewers,
              tsMs: parsed.tsMs,
            };
            setLive(true);
            setViewers(parsed.viewers);
            setTelemetry(snap);
            setTelemetrySeries((prev) => {
              const next = [...prev, snap];
              return next.length > MAX_TELEMETRY_POINTS
                ? next.slice(next.length - MAX_TELEMETRY_POINTS)
                : next;
            });
            break;
          }

          case 'rate_limited':
            setRateLimitUntilMs(Date.now() + parsed.retryAfterMs);
            break;

          case 'error':
            setLastError(parsed.message);
            break;

          case 'pong':
            break;
        }
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (cancelled) {
          setConnectionState('disconnected');
          return;
        }
        setConnectionState('reconnecting');
        const baseDelay = Math.min(15_000, 500 * Math.pow(2, attempt));
        const jitter = Math.floor(Math.random() * 250);
        attempt += 1;
        reconnectTimer = setTimeout(connect, baseDelay + jitter);
      };

      ws.onerror = () => {
        // onclose always fires after onerror and schedules reconnect
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [room, topic]);

  const sendChat = useCallback(
    (text: string): boolean => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      setLastError(null);
      return sendRaw({ type: 'chat', text: trimmed, clientTsMs: Date.now() });
    },
    [sendRaw],
  );

  return {
    connectionState,
    viewers,
    live,
    startedAt,
    messages,
    telemetry,
    telemetrySeries,
    rateLimitUntilMs,
    lastError,
    authedAs,
    sendChat,
  };
}
