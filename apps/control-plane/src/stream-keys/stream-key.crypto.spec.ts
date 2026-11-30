import {
  encodeBase62,
  extractKeyPrefix,
  generateRefreshToken,
  generateStreamKey,
  hashRefreshToken,
  hashStreamKey,
  STREAM_KEY_PREFIX,
} from './stream-key.crypto';
import { streamKeyRedisKey } from '../redis/redis.service';

describe('stream-key.crypto', () => {
  it('generates unique high-entropy stream keys prefixed with live_', () => {
    const k1 = generateStreamKey();
    const k2 = generateStreamKey();

    expect(k1.startsWith(STREAM_KEY_PREFIX)).toBe(true);
    expect(k2.startsWith(STREAM_KEY_PREFIX)).toBe(true);
    expect(k1).not.toBe(k2);
    // 32 random bytes base62-encoded is ~43 chars (+ 5 for `live_`)
    expect(k1.length).toBeGreaterThanOrEqual(40);
    expect(k1.slice(STREAM_KEY_PREFIX.length)).toMatch(/^[0-9A-Za-z]+$/);
  });

  it('produces deterministic lowercase 64-char SHA-256 hex digest', () => {
    const h1 = hashStreamKey('live_devkey_change_me');
    const h2 = hashStreamKey('live_devkey_change_me');
    const h3 = hashStreamKey('live_other');

    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(streamKeyRedisKey(h1)).toBe(`sk:${h1}`);
  });

  it('extracts a safe non-secret prefix', () => {
    const key = 'live_9aK2xPqR1234567890abcdef';
    expect(extractKeyPrefix(key)).toBe('live_9aK2xPq');
  });

  it('encodes edge-case buffers to base62', () => {
    expect(encodeBase62(Buffer.alloc(0))).toBe('');
    expect(encodeBase62(Buffer.from([0]))).toBe('0');
    expect(encodeBase62(Buffer.from([62]))).toBe('10');
  });

  it('generates refresh tokens whose hash matches hashRefreshToken', () => {
    const { token, tokenHash } = generateRefreshToken();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenHash).toBe(hashRefreshToken(token));
  });
});
