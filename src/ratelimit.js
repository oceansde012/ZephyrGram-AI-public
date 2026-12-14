/** Fixed-window in-memory rate limiter. Fine for a single free-tier instance. */
export class RateLimiter {
  constructor(limit, windowMs = 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
    this.timer = setInterval(() => this.sweep(), windowMs);
    this.timer.unref?.();
  }

  /** @returns {{ok: boolean, retryAfterSec: number}} */
  take(key, now = Date.now(), limit = this.limit) {
    let e = this.hits.get(key);
    if (!e || e.reset <= now) {
      e = { count: 0, reset: now + this.windowMs };
      this.hits.set(key, e);
    }
    e.count += 1;
    return { ok: e.count <= limit, retryAfterSec: Math.max(1, Math.ceil((e.reset - now) / 1000)) };
  }

  /** Non-consuming check: true if `key` already used up its window (for brute-force lockouts). */
  blocked(key, now = Date.now()) {
    const e = this.hits.get(key);
    if (!e || e.reset <= now || e.count < this.limit) return { blocked: false, retryAfterSec: 0 };
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((e.reset - now) / 1000)) };
  }

  sweep(now = Date.now()) {
    for (const [k, e] of this.hits) if (e.reset <= now) this.hits.delete(k);
  }

  close() {
    clearInterval(this.timer);
  }
}
