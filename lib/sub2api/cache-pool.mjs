import { HttpError } from '../config.mjs';

/**
 * Generation-based async cache cell. Invalidating bumps `generation` so any
 * stale in-flight response cannot overwrite newer state after mutation/reset.
 */
export class CacheCell {
  data = null;
  error = null;
  lastAttemptAt = 0;
  inFlight = null;
  generation = 0;

  invalidate() {
    this.generation++;
    this.lastAttemptAt = 0;
    this.inFlight = null;
  }

  /**
   * Commit a batched value only if no newer write/invalidation occurred since capture.
   */
  setValueIfGeneration(data, atMs, expectedGeneration) {
    if (this.generation !== expectedGeneration) return false;
    this.generation++;
    this.inFlight = null;
    this.data = data;
    this.error = null;
    this.lastAttemptAt = atMs;
    return true;
  }

  clearData() {
    this.invalidate();
    this.data = null;
    this.error = null;
  }

  async load(
    readFn,
    { force = false, ttlMs = 300_000, retryMs = 15_000, errorRetryMs = 3_000, now = Date.now } = {}
  ) {
    if (this.inFlight) return this.inFlight;
    const elapsed = now() - this.lastAttemptAt;
    const interval = force && this.error ? errorRetryMs : force || this.error ? retryMs : ttlMs;
    if (this.lastAttemptAt > 0 && elapsed < interval) return;

    const startGen = this.generation;
    let settled = false;
    const promise = (async () => {
      try {
        const result = await readFn();
        if (this.generation === startGen) {
          this.data = result;
          this.error = null;
          this.lastAttemptAt = now();
          this.inFlight = null;
          this.generation++;
        }
      } catch (error) {
        if (this.generation === startGen) {
          this.error =
            error instanceof HttpError ? error : new HttpError(502, 'Sub2API 暂时不可用');
          this.lastAttemptAt = now();
          this.inFlight = null;
          this.generation++;
        }
      } finally {
        settled = true;
      }
    })();
    if (!settled && this.generation === startGen) this.inFlight = promise;
    return promise;
  }
}

export class AccountCachePool {
  #map = new Map();

  get(accountId) {
    let entry = this.#map.get(accountId);
    if (!entry) {
      entry = {
        quota: new CacheCell(),
        today: new CacheCell(),
        models: new CacheCell(),
        history: new CacheCell(),
      };
      this.#map.set(accountId, entry);
    }
    return entry;
  }

  peek(accountId) {
    return this.#map.get(accountId) || null;
  }

  invalidateQuota(accountId, { clearData = false } = {}) {
    const cell = this.#map.get(accountId)?.quota;
    if (!cell) return;
    if (clearData) cell.clearData();
    else cell.invalidate();
  }

  prune(validIds) {
    for (const id of this.#map.keys()) {
      if (!validIds.has(id)) this.#map.delete(id);
    }
  }
}
