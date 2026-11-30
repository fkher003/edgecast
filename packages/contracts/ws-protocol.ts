/**
 * Hand-maintained TypeScript contract mirroring `crates/edge/src/ws/protocol.rs`.
 * Used by both the Next.js frontend (M5) and the Node.js `ws` benchmark baseline (M6).
 */

export type WsTopic = 'watch' | 'studio';

export type ClientMessage =
  | { type: 'join'; room: string; topic?: WsTopic }
  | { type: 'auth'; token: string }
  | { type: 'chat'; text: string; clientTsMs?: number }
  | { type: 'ping' };

export interface ChatEntry {
  id: string;
  room: string;
  userId: string;
  displayName: string;
  text: string;
  tsMs: number;
  clientTsMs?: number;
}

export type ServerMessage =
  | { type: 'auth_ok'; userId: string; displayName: string }
  | {
      type: 'joined';
      room: string;
      viewers: number;
      live: boolean;
      startedAt?: string;
      history: ChatEntry[];
    }
  | ({ type: 'chat' } & ChatEntry)
  | { type: 'viewers'; room: string; count: number }
  | { type: 'stream_status'; room: string; live: boolean; startedAt?: string }
  | {
      type: 'telemetry';
      room: string;
      ingestKbps: number;
      egressKbps: number;
      egressGb: number;
      estCostCdnUsd: number;
      estCostSelfhostUsd: number;
      viewers: number;
      tsMs: number;
    }
  | { type: 'rate_limited'; retryAfterMs: number }
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string };
