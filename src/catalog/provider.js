'use strict';
// Outbound HTTP client for external catalogues: timeouts, retry, throttling,
// queue limits and a circuit breaker that backs off after HTTP 429 responses.

class ExternalApiError extends Error {
  constructor(provider, kind, message, status) {
    super(message);
    this.provider = provider;
    this.kind = kind; // 'rate_limited' | 'timeout' | 'network' | 'http_error' | 'busy' | 'bad_response'
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Provider {
  /**
   * @param {string} name
   * @param {{minIntervalMs:number,maxConcurrent:number,maxQueue:number,timeoutMs:number,headers?:object}} opts
   */
  constructor(name, opts) {
    this.name = name;
    this.opts = opts;
    this.active = 0;
    this.lastStart = 0;
    this.queue = [];
    this.timer = null;
    this.cooldownUntil = 0;
    this.consecutive429 = 0;
    this.stats = { requests: 0, errors: 0, rateLimited: 0 };
  }

  schedule(fn) {
    if (this.queue.length >= this.opts.maxQueue) {
      return Promise.reject(new ExternalApiError(this.name, 'busy', `${this.name} request queue is full – please retry shortly`));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.timer || !this.queue.length || this.active >= this.opts.maxConcurrent) return;
    const wait = this.lastStart + this.opts.minIntervalMs - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => { this.timer = null; this.pump(); }, wait);
      return;
    }
    const job = this.queue.shift();
    this.active++;
    this.lastStart = Date.now();
    job.fn().then(job.resolve, job.reject).finally(() => { this.active--; this.pump(); });
    this.pump();
  }

  coolingDown() {
    return this.cooldownUntil > Date.now() ? Math.ceil((this.cooldownUntil - Date.now()) / 1000) : 0;
  }

  async getJson(url, { allow404 = false } = {}) {
    const cd = this.coolingDown();
    if (cd) throw new ExternalApiError(this.name, 'rate_limited', `${this.name} rate limit reached – retrying automatically in ${cd}s`, 429);

    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        this.stats.requests++;
        res = await this.schedule(() => fetch(url, {
          headers: { Accept: 'application/json', ...(this.opts.headers || {}) },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        }));
      } catch (e) {
        this.stats.errors++;
        if (e instanceof ExternalApiError) throw e;
        if (e.name === 'TimeoutError' || e.name === 'AbortError') {
          throw new ExternalApiError(this.name, 'timeout', `${this.name} did not respond within ${Math.round(this.opts.timeoutMs / 1000)}s`);
        }
        if (attempt === 0) { await sleep(500); continue; }
        throw new ExternalApiError(this.name, 'network', `${this.name} is unreachable (${e.cause?.code || e.message})`);
      }

      if (res.status === 429) {
        this.stats.rateLimited++;
        this.consecutive429++;
        const retryAfter = Number(res.headers.get('retry-after'));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : Math.min(900, 30 * 2 ** (this.consecutive429 - 1)); // 30s, 60s, 120s … max 15 min
        this.cooldownUntil = Date.now() + backoff * 1000;
        await res.body?.cancel().catch(() => {});
        throw new ExternalApiError(this.name, 'rate_limited', `${this.name} rate limit reached (HTTP 429) – backing off for ${backoff}s`, 429);
      }
      if (res.status >= 500 && attempt === 0) {
        await res.body?.cancel().catch(() => {});
        await sleep(700);
        continue;
      }
      if (allow404 && res.status === 404) { await res.body?.cancel().catch(() => {}); return null; }
      if (!res.ok) {
        this.stats.errors++;
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
        throw new ExternalApiError(this.name, 'http_error', `${this.name} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
      }
      this.consecutive429 = 0;
      try {
        return await res.json();
      } catch {
        throw new ExternalApiError(this.name, 'bad_response', `${this.name} returned an unreadable response`);
      }
    }
    throw new ExternalApiError(this.name, 'http_error', `${this.name} is temporarily unavailable`);
  }

  status() {
    return { name: this.name, coolingDownSeconds: this.coolingDown(), queued: this.queue.length, active: this.active, ...this.stats };
  }
}

module.exports = { Provider, ExternalApiError };
