import { chmodSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { HttpError, config, normalizeEmail, writeFileAtomically } from '../config.mjs';

export function sanitizeWakeupRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const isoOrNull = (v) =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
  return {
    lastStatus: rec.lastStatus === 'ok' ? 'ok' : rec.lastStatus === 'error' ? 'error' : null,
    lastTrigger:
      rec.lastTrigger === 'manual' || rec.lastTrigger === 'auto-weekly' ? rec.lastTrigger : null,
    lastAt: isoOrNull(rec.lastAt),
    lastModel: typeof rec.lastModel === 'string' && rec.lastModel ? rec.lastModel : null,
    lastPool: typeof rec.lastPool === 'string' && rec.lastPool ? rec.lastPool : null,
    lastError: typeof rec.lastError === 'string' && rec.lastError ? rec.lastError.slice(0, 240) : null,
    lastAutoAttemptAt: isoOrNull(rec.lastAutoAttemptAt),
    lastAutoSuccessAt: isoOrNull(rec.lastAutoSuccessAt),
    lastManualAt: isoOrNull(rec.lastManualAt),
  };
}

export function buildWakeupRecord(
  prev,
  { ok, trigger, modelLabel = null, poolKey = null, error = null, atMs = Date.now() }
) {
  const iso = new Date(atMs).toISOString();
  return {
    lastStatus: ok ? 'ok' : 'error',
    lastTrigger: trigger === 'auto-weekly' ? 'auto-weekly' : 'manual',
    lastAt: iso,
    lastModel: modelLabel || null,
    lastPool: poolKey || null,
    lastError: ok ? null : String(error || '请求失败').slice(0, 240),
    lastAutoAttemptAt: trigger === 'auto-weekly' ? iso : prev?.lastAutoAttemptAt || null,
    lastAutoSuccessAt:
      trigger === 'auto-weekly' && ok ? iso : prev?.lastAutoSuccessAt || null,
    lastManualAt: trigger === 'manual' ? iso : prev?.lastManualAt || null,
  };
}

export function canAutoTriggerRecord(
  rec,
  nowMs = Date.now(),
  {
    cooldownMs = config.autoWeeklyWakeupCooldownMs,
    retryMs = config.autoWeeklyWakeupRetryMs,
  } = {}
) {
  if (!rec) return true;
  if (rec.lastAutoSuccessAt) {
    const successMs = Date.parse(rec.lastAutoSuccessAt);
    if (Number.isFinite(successMs) && successMs > 0 && nowMs - successMs < cooldownMs) {
      return false;
    }
  }
  if (rec.lastAutoAttemptAt) {
    const attemptMs = Date.parse(rec.lastAutoAttemptAt);
    if (Number.isFinite(attemptMs) && attemptMs > 0 && nowMs - attemptMs < retryMs) {
      return false;
    }
  }
  return true;
}

/**
 * Shared 0600 JSON state persistence base used by both flat/scoped Sub2API
 * wakeup state and pooled local AGY wakeup state.
 */
function createJsonStateFile(stateFile, { defaultState, hydrate, lazy = true }) {
  let state = defaultState();
  let loaded = false;

  function save() {
    writeFileAtomically(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!existsSync(stateFile)) {
      if (!lazy) save();
      return;
    }
    try {
      const mode = statSync(stateFile).mode & 0o777;
      if (mode !== 0o600) chmodSync(stateFile, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    try {
      state = hydrate(JSON.parse(readFileSync(stateFile, 'utf8')));
    } catch (err) {
      // Back up corrupt wakeup state and fail-closed (`enabled: false`) so disabled auto-wakeups
      // are never silently re-enabled and lost cooldowns never cause unexpected quota pings.
      const backupPath = `${stateFile}.corrupt-${Date.now()}`;
      try {
        renameSync(stateFile, backupPath);
        chmodSync(backupPath, 0o600);
      } catch {
        // Keep original file untouched if backup rename fails.
      }
      console.warn(
        `[wakeup-store] Corrupt ${stateFile} backed up to ${backupPath}; failing closed with auto-wakeup disabled:`,
        err?.message || err
      );
      const clean = defaultState();
      if (clean?.config && typeof clean.config === 'object') clean.config.enabled = false;
      state = clean;
    }
  }

  if (!lazy) ensureLoaded();

  return {
    get() {
      ensureLoaded();
      return state;
    },
    set(nextState) {
      ensureLoaded();
      state = nextState;
      save();
    },
  };
}

function normalizeAccountKey(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : '';
}

function makePoolEntryKey(accountKey, poolKey) {
  const base = normalizeAccountKey(accountKey);
  if (!base) return '';
  const pool = typeof poolKey === 'string' && poolKey.trim() ? poolKey.trim().toLowerCase() : '';
  return pool ? `${base}::${pool}` : base;
}

/**
 * Persists Sub2API wakeup records lazily with 0600 permissions.
 * Supports per-(account, pool) keys while reading legacy flat account records seamlessly.
 */
export function createAccountWakeupStore(stateFile, { now = () => Date.now() } = {}) {
  const file = createJsonStateFile(stateFile, {
    lazy: true,
    defaultState: () => ({ version: 1, config: { enabled: true }, accounts: {} }),
    hydrate(parsed) {
      const enabled = typeof parsed?.config?.enabled === 'boolean' ? parsed.config.enabled : true;
      const accounts = {};
      if (parsed?.accounts && typeof parsed.accounts === 'object') {
        for (const [k, raw] of Object.entries(parsed.accounts)) {
          const cleanKey = normalizeAccountKey(k);
          const rec = sanitizeWakeupRecord(raw);
          if (cleanKey && rec) accounts[cleanKey] = rec;
        }
      }
      return { version: 1, config: { enabled }, accounts };
    },
  });

  function resolveRecord(accountKey, poolKey = null) {
    const state = file.get();
    const base = normalizeAccountKey(accountKey);
    if (!base) return null;
    if (poolKey) {
      const scoped = state.accounts[makePoolEntryKey(base, poolKey)];
      if (scoped) return scoped;
      // Backward compatibility for legacy flat OpenAI records stored before pool scoping.
      const legacy = state.accounts[base];
      if (legacy && (legacy.lastPool === poolKey || (!legacy.lastPool && poolKey === 'openai'))) {
        return legacy;
      }
      return null;
    }
    // Latest record across all pools for display in single-line summary.
    let best = state.accounts[base] || null;
    const prefix = `${base}::`;
    for (const [k, rec] of Object.entries(state.accounts)) {
      if (!k.startsWith(prefix)) continue;
      if (!best || (Date.parse(rec.lastAt || '') || 0) >= (Date.parse(best.lastAt || '') || 0)) {
        best = rec;
      }
    }
    return best;
  }

  return {
    getConfig() {
      return { enabled: Boolean(file.get().config.enabled) };
    },
    updateConfig({ enabled } = {}) {
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须为布尔值');
      file.set({ ...file.get(), config: { enabled } });
      return { enabled };
    },
    getAccountStatus(accountKey, poolKey = null) {
      const rec = resolveRecord(accountKey, poolKey);
      return rec ? { ...rec } : null;
    },
    getAccountPools(accountKey) {
      const state = file.get();
      const base = normalizeAccountKey(accountKey);
      if (!base) return {};
      const out = {};
      const legacy = state.accounts[base];
      if (legacy?.lastPool) out[legacy.lastPool] = { ...legacy };
      const prefix = `${base}::`;
      for (const [k, rec] of Object.entries(state.accounts)) {
        if (k.startsWith(prefix)) out[k.slice(prefix.length)] = { ...rec };
      }
      return out;
    },
    recordResult(accountKey, result) {
      const base = normalizeAccountKey(accountKey);
      if (!base) return null;
      const poolKey = typeof result?.poolKey === 'string' && result.poolKey.trim() ? result.poolKey.trim() : null;
      const storageKey = makePoolEntryKey(base, poolKey);
      const state = file.get();
      const prev = resolveRecord(base, poolKey);
      const next = buildWakeupRecord(prev, { atMs: now(), ...result, poolKey });
      file.set({
        ...state,
        accounts: { ...state.accounts, [storageKey]: next },
      });
      return { ...next };
    },
    canAutoTrigger(accountKey, nowMs = now(), opts = {}, poolKey = null) {
      return canAutoTriggerRecord(resolveRecord(accountKey, poolKey), nowMs, opts);
    },
  };
}

/**
 * Persists per-(email, pool) wakeup records for local Antigravity profiles.
 */
export function createPooledWakeupStore(
  stateFile = config.wakeupStateFile,
  { validPools = ['gemini', '3p'], defaultPools = ['gemini'], now = () => Date.now() } = {}
) {
  const sanitizePools = (pools, fallback) => {
    if (!Array.isArray(pools)) return [...fallback];
    const unique = new Set(pools.filter((item) => typeof item === 'string' && validPools.includes(item)));
    const ordered = validPools.filter((p) => unique.has(p));
    return ordered.length > 0 ? ordered : [...fallback];
  };

  const file = createJsonStateFile(stateFile, {
    lazy: false,
    defaultState: () => ({ version: 1, config: { enabled: true, pools: [...defaultPools] }, accounts: {} }),
    hydrate(parsed) {
      const enabled = typeof parsed?.config?.enabled === 'boolean' ? parsed.config.enabled : true;
      const pools = sanitizePools(parsed?.config?.pools, defaultPools);
      const accounts = {};
      if (parsed?.accounts && typeof parsed.accounts === 'object') {
        for (const [rawEmail, entry] of Object.entries(parsed.accounts)) {
          const emailKey = normalizeEmail(rawEmail);
          if (!emailKey || !entry || typeof entry !== 'object') continue;
          const cleaned = {};
          for (const pool of validPools) {
            const rec = sanitizeWakeupRecord(entry[pool]);
            if (rec) cleaned[pool] = rec;
          }
          if (Object.keys(cleaned).length > 0) accounts[emailKey] = cleaned;
        }
      }
      return { version: 1, config: { enabled, pools }, accounts };
    },
  });

  return {
    getConfig() {
      const cfg = file.get().config;
      return { enabled: Boolean(cfg.enabled), pools: [...cfg.pools] };
    },
    updateConfig({ enabled, pools } = {}) {
      const state = file.get();
      let nextEnabled = state.config.enabled;
      let nextPools = state.config.pools;

      if (enabled !== undefined) {
        if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled 必须为布尔值');
        nextEnabled = enabled;
      }

      if (pools !== undefined) {
        if (!Array.isArray(pools)) throw new HttpError(400, 'pools 必须为非空数组');
        const unique = new Set();
        for (const p of pools) {
          if (typeof p !== 'string' || !validPools.includes(p)) {
            throw new HttpError(400, `无效的模型池，仅支持 ${validPools.join(' 或 ')}`);
          }
          unique.add(p);
        }
        if (unique.size === 0) throw new HttpError(400, '至少需启用一个自动激活模型池');
        nextPools = validPools.filter((p) => unique.has(p));
      }

      file.set({ ...state, config: { enabled: nextEnabled, pools: nextPools } });
      return this.getConfig();
    },
    getAccountStatus(email) {
      const emailKey = normalizeEmail(email);
      const entry = emailKey ? file.get().accounts[emailKey] : null;
      if (!entry) return {};
      const out = {};
      for (const pool of validPools) {
        if (entry[pool]) out[pool] = { ...entry[pool] };
      }
      return out;
    },
    getPoolRecord(email, pool) {
      const emailKey = normalizeEmail(email);
      if (!emailKey || !validPools.includes(pool)) return null;
      const rec = file.get().accounts[emailKey]?.[pool];
      return rec ? { ...rec } : null;
    },
    recordResult(email, pool, result) {
      const emailKey = normalizeEmail(email);
      if (!emailKey || !validPools.includes(pool)) return null;
      const state = file.get();
      const prevEntry = state.accounts[emailKey] || {};
      const nextRec = buildWakeupRecord(prevEntry[pool], { atMs: now(), ...result, poolKey: pool });
      file.set({
        ...state,
        accounts: {
          ...state.accounts,
          [emailKey]: { ...prevEntry, [pool]: nextRec },
        },
      });
      return { ...nextRec };
    },
    canAutoTrigger(email, pool, nowMs = now(), opts = {}) {
      return canAutoTriggerRecord(this.getPoolRecord(email, pool), nowMs, opts);
    },
  };
}
