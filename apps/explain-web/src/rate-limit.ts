/** In-memory token bucket per client key. Good enough for one instance; replace at the edge (WAF) in production. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updated: number }>();

  constructor(
    private readonly opts: { capacity: number; refillPerMinute: number; now?: () => number },
  ) {}

  take(key: string): boolean {
    const now = (this.opts.now ?? Date.now)();
    const b = this.buckets.get(key) ?? { tokens: this.opts.capacity, updated: now };
    const refill = ((now - b.updated) / 60_000) * this.opts.refillPerMinute;
    b.tokens = Math.min(this.opts.capacity, b.tokens + refill);
    b.updated = now;
    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 50_000) this.evict(now);
    return allowed;
  }

  private evict(now: number): void {
    for (const [k, b] of this.buckets) if (now - b.updated > 10 * 60_000) this.buckets.delete(k);
  }
}
