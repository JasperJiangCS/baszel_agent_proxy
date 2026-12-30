import { CacheCell as SharedCacheCell } from '../core/cache-cell.mjs';

export class CacheCell extends SharedCacheCell {
  constructor() {
    super('Sub2API 暂时不可用');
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
