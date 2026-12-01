import { CONTROL_PLANE_URL, EDGE_HTTP_URL } from './config';
import type { PricingConfig } from './cost';

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
}

export interface ChannelDto {
  id: string;
  slug: string;
  title: string;
  ownerDisplayName?: string;
  createdAt?: string;
}

export interface AuthResponse {
  accessToken: string;
  expiresIn: number;
  user: UserDto;
  channel: ChannelDto;
}

export interface StreamKeyListItem {
  id: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedStreamKey {
  id: string;
  key: string;
  keyPrefix: string;
  createdAt: string;
  revokedCount?: number;
}

export interface StreamSessionDto {
  id: string;
  channelId: string;
  mediamtxSourceId: string | null;
  startedAt: string;
  endedAt: string | null;
  peakViewers: number;
  ingestBytes: number;
  egressBytes: number;
  estCostCdnUsd: number;
  estCostSelfhostUsd: number;
}

export interface SessionMetricPoint {
  minute: string;
  ingestBytes: number;
  egressBytes: number;
  viewers: number;
}

export interface SessionMetricsResponse {
  session: StreamSessionDto;
  metrics: SessionMetricPoint[];
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(`${CONTROL_PLANE_URL}${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const msg =
      typeof parsed === 'object' && parsed !== null && 'message' in parsed
        ? Array.isArray((parsed as { message: unknown }).message)
          ? (parsed as { message: string[] }).message.join(', ')
          : String((parsed as { message: unknown }).message)
        : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }

  return parsed as T;
}

export const controlPlaneApi = {
  register: (body: {
    email: string;
    password: string;
    displayName: string;
    slug?: string;
  }) =>
    apiFetch<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  login: (body: { email: string; password: string }) =>
    apiFetch<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  refresh: () =>
    apiFetch<AuthResponse>('/auth/refresh', {
      method: 'POST',
    }),

  logout: () =>
    apiFetch<void>('/auth/logout', {
      method: 'POST',
    }),

  getPublicChannel: (slug: string) =>
    apiFetch<ChannelDto>(`/channels/${encodeURIComponent(slug)}`),

  getMyChannel: (token: string) => apiFetch<ChannelDto>('/channels/me', {}, token),

  updateMyChannel: (token: string, title: string) =>
    apiFetch<ChannelDto>(
      '/channels/me',
      { method: 'PATCH', body: JSON.stringify({ title }) },
      token,
    ),

  listStreamKeys: (token: string) =>
    apiFetch<StreamKeyListItem[]>('/channels/me/stream-keys', {}, token),

  createStreamKey: (token: string) =>
    apiFetch<CreatedStreamKey>('/channels/me/stream-keys', { method: 'POST' }, token),

  rotateStreamKey: (token: string) =>
    apiFetch<CreatedStreamKey>('/channels/me/stream-keys/rotate', { method: 'POST' }, token),

  revokeStreamKey: (token: string, id: string) =>
    apiFetch<void>(`/channels/me/stream-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }, token),

  listSessions: (token: string) =>
    apiFetch<StreamSessionDto[]>('/channels/me/sessions', {}, token),

  getSessionMetrics: (token: string, sessionId: string) =>
    apiFetch<SessionMetricsResponse>(
      `/sessions/${encodeURIComponent(sessionId)}/metrics`,
      {},
      token,
    ),
};

export async function fetchPricing(): Promise<PricingConfig> {
  const res = await fetch(`${EDGE_HTTP_URL}/pricing`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Failed to fetch pricing (${res.status})`);
  }
  return (await res.json()) as PricingConfig;
}
