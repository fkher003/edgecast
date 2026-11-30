export const REFRESH_COOKIE_NAME = 'edgecast_refresh';

export interface JwtPayload {
  sub: string;
  email: string;
  displayName: string;
  channelId: string;
  slug: string;
}

export interface AuthenticatedUser {
  userId: string;
  email: string;
  displayName: string;
  channelId: string;
  slug: string;
}
