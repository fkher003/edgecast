export const CONTROL_PLANE_URL =
  process.env.NEXT_PUBLIC_CONTROL_PLANE_URL ?? 'http://localhost:4000';

export const EDGE_HTTP_URL =
  process.env.NEXT_PUBLIC_EDGE_HTTP_URL ?? 'http://localhost:8080';

export const EDGE_WS_URL =
  process.env.NEXT_PUBLIC_EDGE_WS_URL ?? 'ws://localhost:8080/ws';

export const HLS_BASE_URL =
  process.env.NEXT_PUBLIC_HLS_BASE_URL ?? 'http://localhost:8888';

export const RTMP_INGEST_URL =
  process.env.NEXT_PUBLIC_RTMP_INGEST_URL ?? 'rtmp://localhost:1935/live';

export function hlsPlaylistUrl(slug: string): string {
  return `${HLS_BASE_URL.replace(/\/$/, '')}/live/${encodeURIComponent(slug)}/index.m3u8`;
}
