import { createAntigravityAdapter } from './antigravity.mjs';
import { createOpenAiAdapter } from './openai.mjs';

/**
 * Platform adapter registry for Sub2API accounts.
 * Adding a new Sub2API group/platform only requires registering a new adapter here.
 */
export function createAdapterRegistry(adapters = [createOpenAiAdapter(), createAntigravityAdapter()]) {
  const byPlatform = new Map();

  function register(adapter) {
    if (!adapter || typeof adapter.platform !== 'string' || !adapter.platform) {
      throw new Error('Sub2API adapter requires a non-empty platform name');
    }
    byPlatform.set(adapter.platform, adapter);
  }

  for (const adapter of adapters) register(adapter);

  return {
    register,
    get(platform) {
      return byPlatform.get(platform) || null;
    },
    matchAccount(account) {
      for (const adapter of byPlatform.values()) {
        if (adapter.matchesAccount(account)) return adapter;
      }
      return null;
    },
  };
}
