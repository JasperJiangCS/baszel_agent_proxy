import { CacheCell } from './cache-cell.mjs';

// Accept only a short release identifier from the running gateway, never a
// latest-release hint, diagnostics or an arbitrary upstream display string.
export function gatewayVersion(raw) {
  if (typeof raw !== 'string' || raw.length > 48) return null;
  const value = raw.trim().replace(/^v/i, '');
  return /^\d+\.\d+\.\d+(?:-[\da-z]+(?:[.-][\da-z]+)*)?(?:\+[\da-z]+(?:[.-][\da-z]+)*)?$/i.test(value)
    ? value : null;
}

// Gateway-wide, not per account. Store only the projected version. A detail
// read can supersede a slower version-only request without a second fetch.
export function createVersionCache(read, now) {
  const cell = new CacheCell();
  async function getVersion() {
    await cell.load(read, { now, ttlMs: 300_000, retryMs: 60_000 });
    return { version: cell.error ? null : cell.data };
  }
  function remember(version, at) {
    if (version && at >= cell.lastAttemptAt) cell.setValueIfGeneration(version, at, cell.generation);
  }
  return { getVersion, remember, clear: () => cell.clearData() };
}
