import { apiRequest } from '../api.js';

// One release per authenticated gateway, shared by the overview, detail and
// all account selections. Never wait for optional metadata before painting.
export function createGatewayVersion({ path, signal, onUnauthorized, onChange, request = apiRequest, now = Date.now }) {
  let version = null;
  let nextCheck = 0;

  function remember(value) {
    version = value || null;
    nextCheck = now() + (version ? 300_000 : 60_000);
  }

  async function load() {
    if (signal.aborted || now() < nextCheck) return;
    nextCheck = Infinity;
    let value = null;
    try {
      const result = await request(path, {
        method: 'GET', signal, timeoutMs: 10_000,
        onUnauthorized: () => { if (!signal.aborted) onUnauthorized(); },
      });
      value = result?.version || null;
    } catch { /* A missing version is not a quota failure. */ }
    // A newer detail snapshot may have supplied the version in the meantime.
    if (signal.aborted || nextCheck !== Infinity) return;
    const changed = version !== value;
    remember(value);
    if (changed) onChange();
  }

  return { get version() { return version; }, load, remember };
}
