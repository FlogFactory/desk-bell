/** Sliding-window rate limiter: at most `limit` hits per `windowMs` for each key. */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Whether a hit for `key` would be allowed now, without recording one. */
  check(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length < this.limit;
  }

  /** Records a hit for `key` if it is allowed, and reports whether it was. */
  allow(key: string, now = Date.now()): boolean {
    if (this.hits.size > 10_000) this.sweep(now);
    const recent = this.recent(key, now);
    const ok = recent.length < this.limit;
    if (ok) recent.push(now);
    this.hits.set(key, recent);
    return ok;
  }

  private recent(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
  }

  private sweep(now: number) {
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= this.windowMs)) this.hits.delete(key);
    }
  }
}

/**
 * The key one visitor is rate-limited under. IPv4 addresses are used as-is; an IPv6
 * host is usually handed a whole /64, so IPv6 addresses are keyed by that prefix.
 */
export function clientKey(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':') + '::/64';
}
