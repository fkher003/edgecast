export interface AppConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  jwtAccessSecret: string;
  jwtAccessTtlSec: number;
  refreshTokenTtlDays: number;
  internalApiSecret: string;
  cookieSecure: boolean;
  corsOrigin: string;
  edgeEventsStream: string;
}

export function loadConfig(): AppConfig {
  const port = parseInt(process.env.CONTROL_PLANE_PORT ?? process.env.PORT ?? '4000', 10);
  const jwtAccessTtlSec = parseInt(process.env.JWT_ACCESS_TTL_SEC ?? '900', 10);
  const refreshTokenTtlDays = parseInt(process.env.REFRESH_TOKEN_TTL_DAYS ?? '7', 10);

  return {
    port: Number.isNaN(port) ? 4000 : port,
    databaseUrl:
      process.env.DATABASE_URL ??
      'postgresql://edgecast:edgecast@127.0.0.1:5432/edgecast?schema=public',
    redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    jwtAccessSecret:
      process.env.JWT_ACCESS_SECRET ?? 'dev_jwt_access_secret_change_in_prod_32chars',
    jwtAccessTtlSec: Number.isNaN(jwtAccessTtlSec) ? 900 : jwtAccessTtlSec,
    refreshTokenTtlDays: Number.isNaN(refreshTokenTtlDays) ? 7 : refreshTokenTtlDays,
    internalApiSecret:
      process.env.INTERNAL_API_SECRET ?? 'dev_internal_shared_secret_change_me',
    cookieSecure: process.env.COOKIE_SECURE === 'true',
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:3000',
    edgeEventsStream: process.env.EDGE_EVENTS_STREAM ?? 'edge:events',
  };
}
