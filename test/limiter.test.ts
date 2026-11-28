import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/limiter';

describe('RateLimiter', () => {
  it('allows up to the limit per key within the window, then frees up as hits age out', () => {
    const limiter = new RateLimiter(3, 1000);
    expect([0, 10, 20, 30].map((t) => limiter.allow('a', t))).toEqual([true, true, true, false]);
    expect(limiter.allow('b', 30)).toBe(true);
    expect(limiter.allow('a', 999)).toBe(false);
    expect(limiter.allow('a', 1000)).toBe(true);
  });
});
