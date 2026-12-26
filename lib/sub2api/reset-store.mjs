import { chmodSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config, writeFileAtomically } from '../config.mjs';

const RESET_CHECK_MS = 60_000;

/**
 * Persists in-flight / unconfirmed quota reset records to prevent double-charging
 * reset credits when an upstream HTTP response is lost.
 */
export class QuotaResetStore {
  #file;
  #states;
  #inFlight = new Set();

  constructor(file = join(dirname(config.historyFile), 'codex-quota-resets.json')) {
    this.#file = file;
    this.#states = this.#load();
  }

  #load() {
    try {
      try {
        chmodSync(this.#file, 0o600);
      } catch {
        // Ignore missing file or non-owner chmod errors.
      }
      const entries = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (
        !Array.isArray(entries) ||
        !entries.every(
          ([id, state]) =>
            /^[1-9]\d*$/.test(id) &&
            Number.isSafeInteger(state?.credits) &&
            state.credits > 0 &&
            Number.isFinite(state.startedAt) &&
            typeof state.confirmed === 'boolean'
        )
      ) {
        throw new Error('Invalid quota reset state');
      }
      return new Map(entries);
    } catch (error) {
      if (error.code === 'ENOENT') return new Map();
      console.warn('[Sub2API quota] Could not read quota reset state');
      return null;
    }
  }

  get isAvailable() {
    return this.#states !== null;
  }

  get(accountId) {
    return this.#states?.get(accountId) || null;
  }

  isInFlight(accountId) {
    return this.#inFlight.has(accountId);
  }

  markInFlight(accountId) {
    this.#inFlight.add(accountId);
  }

  clearInFlight(accountId) {
    this.#inFlight.delete(accountId);
  }

  save(accountId, state) {
    if (!this.#states) throw new Error('QuotaResetStore unavailable');
    const updated = new Map(this.#states);
    if (state) updated.set(accountId, state);
    else updated.delete(accountId);
    writeFileAtomically(this.#file, JSON.stringify([...updated]), { mode: 0o600 });
    if (state) this.#states.set(accountId, state);
    else this.#states.delete(accountId);
  }

  pendingReason(accountId, quota) {
    if (!this.#states) return 'unavailable';
    const state = this.#states.get(accountId);
    if (!state) return null;
    if (!state.confirmed) return 'unknown';
    const fetchedAt = Date.parse(quota?.fetchedAt);
    if (!Number.isSafeInteger(quota?.resetCredits) || !(fetchedAt >= state.startedAt)) return 'balance';
    if (quota.resetCredits < state.credits) return null;
    if (fetchedAt < state.startedAt + RESET_CHECK_MS) return 'balance';
    return quota.resetCredits === state.credits ? 'balance-stale' : null;
  }

  reconcile(accountId, quota) {
    if (this.#inFlight.has(accountId)) return 'in-flight';
    const reason = this.pendingReason(accountId, quota);
    if (reason) return reason;
    if (this.#states.has(accountId)) {
      try {
        this.save(accountId, null);
      } catch {
        console.warn('[Sub2API quota] Could not clear the reconciled reset record');
      }
    }
    return null;
  }
}
