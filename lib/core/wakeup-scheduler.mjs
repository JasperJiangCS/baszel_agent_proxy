/**
 * Reusable jittered weekly double-full wakeup scheduler with RAII disposal.
 * Callers supply candidate descriptors `{ key, flightKey?, isEligible(), run() }`.
 */
export class WakeupScheduler {
  #timers = new Map();
  #disposed = false;
  #jitterMinMs;
  #jitterMaxMs;
  #random;

  constructor({ jitterMinMs = 2 * 60_000, jitterMaxMs = 15 * 60_000, random = Math.random } = {}) {
    this.#jitterMinMs = Math.max(0, jitterMinMs);
    this.#jitterMaxMs = Math.max(this.#jitterMinMs, jitterMaxMs);
    this.#random = random;
  }

  reconcile({ enabled, candidates, isInFlight }) {
    if (this.#disposed || !enabled) {
      this.cancelAll();
      return;
    }

    const wantedKeys = new Set();
    for (const candidate of candidates) {
      if (!candidate?.key) continue;
      wantedKeys.add(candidate.key);
      if (this.#timers.has(candidate.key) || isInFlight?.(candidate)) continue;

      const span = this.#jitterMaxMs - this.#jitterMinMs + 1;
      const delayMs = this.#jitterMinMs + Math.floor(this.#random() * span);
      const timer = setTimeout(() => {
        this.#timers.delete(candidate.key);
        if (this.#disposed) return;
        if (candidate.isEligible && !candidate.isEligible()) return;
        Promise.resolve()
          .then(() => candidate.run())
          .catch((err) => {
            console.warn(`[wakeup-scheduler] task failed for ${candidate.key}:`, err?.message || err);
          });
      }, delayMs);
      timer.unref?.();
      this.#timers.set(candidate.key, timer);
    }

    for (const [key, timer] of this.#timers.entries()) {
      if (!wantedKeys.has(key)) {
        clearTimeout(timer);
        this.#timers.delete(key);
      }
    }
  }

  cancelAll() {
    for (const timer of this.#timers.values()) {
      clearTimeout(timer);
    }
    this.#timers.clear();
  }

  dispose() {
    this.#disposed = true;
    this.cancelAll();
  }

  get pendingCount() {
    return this.#timers.size;
  }
}
