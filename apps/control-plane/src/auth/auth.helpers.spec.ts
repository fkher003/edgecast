import { CHANNEL_SLUG_REGEX } from './auth.dto';
import { deriveSlugFromDisplayName } from './auth.service';

describe('auth helpers', () => {
  it('derives valid slugs matching MediaMTX path regex', () => {
    for (const [name, email] of [
      ['Alice Streamer', 'alice@example.com'],
      ['Nguyễn Văn A!!!', 'nguyenvana@example.com'],
      ['A', 'a@b.co'],
      ['A Very Long Display Name That Exceeds Thirty Two Characters Easily', 'x@y.com'],
    ]) {
      const slug = deriveSlugFromDisplayName(name, email);
      expect(slug).toMatch(CHANNEL_SLUG_REGEX);
    }
  });

  it('rejects invalid channel slugs', () => {
    expect('ab').not.toMatch(CHANNEL_SLUG_REGEX);
    expect('-leading').not.toMatch(CHANNEL_SLUG_REGEX);
    expect('trailing-').not.toMatch(CHANNEL_SLUG_REGEX);
    expect('UPPER').not.toMatch(CHANNEL_SLUG_REGEX);
    expect('has_underscore').not.toMatch(CHANNEL_SLUG_REGEX);
    expect('demo').toMatch(CHANNEL_SLUG_REGEX);
    expect('alice-live-01').toMatch(CHANNEL_SLUG_REGEX);
  });
});
