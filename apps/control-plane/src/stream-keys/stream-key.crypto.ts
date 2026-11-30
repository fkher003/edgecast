import { createHash, randomBytes } from 'node:crypto';

const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const STREAM_KEY_PREFIX = 'live_';
const RANDOM_BYTE_LENGTH = 32;

/**
 * Encodes raw bytes to Base62 (big-endian unsigned integer division).
 * 32 random bytes -> ~43 base62 chars (~256 bits of entropy).
 */
export function encodeBase62(bytes: Buffer): string {
  if (bytes.length === 0) return '';
  let value = BigInt(`0x${bytes.toString('hex')}`);
  if (value === 0n) return '0';

  const chars: string[] = [];
  const base = 62n;
  while (value > 0n) {
    const rem = Number(value % base);
    chars.push(BASE62_ALPHABET[rem]);
    value /= base;
  }
  return chars.reverse().join('');
}

/**
 * Generates a high-entropy stream key: `live_` + base62(32 random bytes).
 * Plaintext is shown to the streamer exactly once; only SHA-256 hex is persisted.
 */
export function generateStreamKey(): string {
  const secret = encodeBase62(randomBytes(RANDOM_BYTE_LENGTH));
  return `${STREAM_KEY_PREFIX}${secret}`;
}

/**
 * Lowercase 64-char SHA-256 hex digest used as DB unique key and Redis cache key (`sk:{hash}`).
 */
export function hashStreamKey(plaintextKey: string): string {
  return createHash('sha256').update(plaintextKey, 'utf8').digest('hex');
}

/**
 * Safe non-secret display prefix (e.g. `live_9aK2xP...` -> first 12 characters).
 */
export function extractKeyPrefix(plaintextKey: string): string {
  return plaintextKey.slice(0, 12);
}

/**
 * Generates an opaque 32-byte hex refresh token and its SHA-256 hash.
 */
export function generateRefreshToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
  return { token, tokenHash };
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
