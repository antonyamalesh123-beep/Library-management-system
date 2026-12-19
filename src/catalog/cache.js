'use strict';
// Two-level cache (in-memory LRU + SQLite) with in-flight request de-duplication.

class Cache {
  constructor(db, { maxMemoryEntries = 500 } = {}) {
    this.db = db;
    this.max = maxMemoryEntries;
    this.mem = new Map();
    this.inflight = new Map();
    this.stats = { hits: 0, misses: 0 };
    this.getStmt = db.prepare('SELECT payload, expires_at FROM api_cache WHERE cache_key = ?');
    this.setStmt = db.prepare('INSERT INTO api_cache (cache_key, payload, expires_at) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at');
  }

  get(key) {
    const now = Date.now();
    const m = this.mem.get(key);
    if (m) {
      if (m.expires > now) {
        this.mem.delete(key);
        this.mem.set(key, m); // refresh LRU position
        this.stats.hits++;
        return m.value;
      }
      this.mem.delete(key);
    }
    const row = this.getStmt.get(key);
    if (row && row.expires_at > now) {
      const value = JSON.parse(row.payload);
      this.remember(key, value, row.expires_at);
      this.stats.hits++;
      return value;
    }
    this.stats.misses++;
    return undefined;
  }

  set(key, value, ttlMs) {
    const expires = Date.now() + ttlMs;
    this.remember(key, value, expires);
    this.setStmt.run(key, JSON.stringify(value), expires);
  }

  remember(key, value, expires) {
    this.mem.set(key, { value, expires });
    while (this.mem.size > this.max) this.mem.delete(this.mem.keys().next().value);
  }

  /** Returns a cached value or runs producer() once even when many callers ask concurrently. */
  async wrap(key, producer) {
    const hit = this.get(key);
    if (hit !== undefined) return { value: hit, cached: true };
    if (this.inflight.has(key)) return { value: await this.inflight.get(key), cached: false };
    const p = (async () => {
      const { value, ttlMs } = await producer();
      if (ttlMs > 0) this.set(key, value, ttlMs);
      return value;
    })();
    this.inflight.set(key, p);
    try {
      return { value: await p, cached: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  purgeExpired() {
    this.db.prepare('DELETE FROM api_cache WHERE expires_at < ?').run(Date.now());
  }
}

module.exports = { Cache };
