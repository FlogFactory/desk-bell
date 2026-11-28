import { describe, expect, it } from 'vitest';
import { RateLimiter, clientKey } from '../src/limiter';

describe('RateLimiter', () => {
  it('allows up to the limit per key within the window, then frees up as hits age out', () => {
    const limiter = new RateLimiter(3, 1000);
    expect([0, 10, 20, 30].map((t) => limiter.allow('a', t))).toEqual([true, true, true, false]);
    expect(limiter.allow('b', 30)).toBe(true);
    expect(limiter.allow('a', 999)).toBe(false);
    expect(limiter.allow('a', 1000)).toBe(true);
  });

  it('checks without spending the allowance', () => {
    const limiter = new RateLimiter(1, 1000);
    expect(limiter.check('a', 0)).toBe(true);
    expect(limiter.check('a', 0)).toBe(true);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.check('a', 0)).toBe(false);
  });
});

describe('clientKey', () => {
  it('keeps IPv4 addresses and groups IPv6 addresses by /64', () => {
    expect(clientKey('198.51.100.7')).toBe('198.51.100.7');
    expect(clientKey('::ffff:198.51.100.7')).toBe('::ffff:198.51.100.7');
    expect(clientKey('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientKey('2001:db8::')).toBe('2001:db8:0:0::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
  });
});
